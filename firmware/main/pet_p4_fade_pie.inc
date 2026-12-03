/* 128-bit PIE (Processor Instruction Extensions) kernel for the cross-fade
 * blend, ESP32-P4 only. pet_fade_blend_rows() dispatches here for aligned
 * 8-pixel chunks; every lane computes exactly pet_fade_pixel()'s per-channel
 * floor lerp, so the result stays bit-identical to the scalar path
 * (tests/p4_crossfade_math_test.py proves a lane-exact C model of this
 * register flow against the scalar pixel formula on random inputs).
 *
 * Kernel shape:
 *  - Each RGB565 channel is widened before the 5-bit step lerp; every 16-bit
 *    lane below stays in [0, 2016], so no PIE saturating/rounding mode can
 *    change the result across P4 silicon revisions (v3.x retuned saturation).
 *  - q0/q1 reload the same chunk per channel phase so the eight Q registers
 *    hold exactly: data pair, output accumulator (q2), and the broadcast
 *    constants q3=0x07E0 (green field), q4=W, q5=32-W, q6=11, q7=5.
 *    No stack spills inside the loop.
 *  - Blue is extracted as (x << 11) >> 11 (16-bit lane truncation isolates
 *    bits 0-4) and red as x >> 11, so only one mask broadcast is needed.
 *  - The chunk reloads use esp.vld.128.xp with a4 held at zero: the .ip form
 *    refuses a zero immediate in the assembler, and .xp takes its increment
 *    from a-class registers only (hence the pinned register ABI below).
 *  - PIE coprocessor assembly is GCC-only (ESP-IDF SOC_CPU_HAS_PIE notes it);
 *    clang and non-P4 targets build the portable scalar fallback below. The
 *    P4 toolchain names the extension xespv (older spellings: xesppie).
 *
 * Define PET_P4_FADE_NO_PIE=1 to force the scalar path everywhere (device
 * kill switch without touching call sites).
 */

#pragma once

#if defined(__riscv) && !defined(__clang__) && !defined(PET_P4_FADE_NO_PIE) \
    && (defined(__riscv_xesppie) || defined(__riscv_xespv))
#define PET_FADE_VEC_ENABLED 1
#else
#define PET_FADE_VEC_ENABLED 0
#endif

#define PET_FADE_VEC_BYTES 16u
#define PET_FADE_VEC_PIXELS 8u

#if PET_FADE_VEC_ENABLED
/* pixels must be a positive multiple of PET_FADE_VEC_PIXELS; both buffers
 * must be 16-byte aligned (checked by the caller). w is in 1..31. */
static inline void pet_fade_blend_rows_vec(uint16_t *dst, const uint16_t *from,
                                           size_t pixels, unsigned w) {
  /* Lane constants: one esp.vldbc.16 broadcast load per Q register; the
   * .ip immediates below advance the table pointer by 2 bytes per entry. */
  uint16_t k[5] = {
    (uint16_t)w,
    (uint16_t)(PET_FADE_STEPS - w),
    0x07E0u,
    5u,
    11u,
  };
  register uint16_t *r_dst __asm__("a0") = dst;
  register const uint16_t *r_src __asm__("a1") = from;
  register size_t r_n __asm__("a2") = pixels >> 3;
  register const uint16_t *r_k __asm__("a3") = k;
  register uintptr_t r_zr __asm__("a4") = 0;
  __asm__ volatile(
    "beqz   a2, 2f\n"
    "esp.vldbc.16.ip q4, a3, 2\n"
    "esp.vldbc.16.ip q5, a3, 2\n"
    "esp.vldbc.16.ip q3, a3, 2\n"
    "esp.vldbc.16.ip q7, a3, 2\n"
    "esp.vldbc.16.ip q6, a3, 2\n"
    "1:\n"
    "esp.zero.q      q2\n"
    /* red: field bits 11-15, x >> 11 isolates the 5-bit channel */
    "esp.vld.128.xp  q0, a1, a4\n"
    "esp.vld.128.xp  q1, a0, a4\n"
    "esp.vsrd.16     q0, q0, q6\n"
    "esp.vsrd.16     q1, q1, q6\n"
    "esp.vmul.s16    q0, q0, q5\n"
    "esp.vmul.s16    q1, q1, q4\n"
    "esp.vadd.s16    q1, q1, q0\n"
    "esp.vsrd.16     q1, q1, q7\n"
    "esp.vsld.16     q1, q1, q6\n"
    "esp.orq         q2, q2, q1\n"
    /* green: field bits 5-10, (x & 0x07E0) >> 5 isolates the 6-bit channel;
     * the same mask reinserts ((acc >> 5) << 5) because acc <= 2016 < 2048 */
    "esp.vld.128.xp  q0, a1, a4\n"
    "esp.vld.128.xp  q1, a0, a4\n"
    "esp.andq        q0, q0, q3\n"
    "esp.andq        q1, q1, q3\n"
    "esp.vsrd.16     q0, q0, q7\n"
    "esp.vsrd.16     q1, q1, q7\n"
    "esp.vmul.s16    q0, q0, q5\n"
    "esp.vmul.s16    q1, q1, q4\n"
    "esp.vadd.s16    q1, q1, q0\n"
    "esp.andq        q1, q1, q3\n"
    "esp.orq         q2, q2, q1\n"
    /* blue: field bits 0-4, (x << 11) >> 11 isolates the 5-bit channel */
    "esp.vld.128.xp  q0, a1, a4\n"
    "esp.vld.128.xp  q1, a0, a4\n"
    "esp.vsld.16     q0, q0, q6\n"
    "esp.vsrd.16     q0, q0, q6\n"
    "esp.vsld.16     q1, q1, q6\n"
    "esp.vsrd.16     q1, q1, q6\n"
    "esp.vmul.s16    q0, q0, q5\n"
    "esp.vmul.s16    q1, q1, q4\n"
    "esp.vadd.s16    q1, q1, q0\n"
    "esp.vsrd.16     q1, q1, q7\n"
    "esp.orq         q2, q2, q1\n"
    /* store one blended chunk, advance both cursors */
    "esp.vst.128.ip  q2, a0, 16\n"
    "addi   a1, a1, 16\n"
    "addi   a2, a2, -1\n"
    "bnez   a2, 1b\n"
    "2:\n"
    : "+r"(r_dst), "+r"(r_src), "+r"(r_n), "+r"(r_k)
    : "r"(r_zr)
    : "memory");
}
#else
/* Portable fallback: identical arithmetic to the pre-SIMD loop. */
static inline void pet_fade_blend_rows_vec(uint16_t *dst, const uint16_t *from,
                                           size_t pixels, unsigned w) {
  for (size_t i = 0; i < pixels; i++) dst[i] = pet_fade_pixel(from[i], dst[i], w);
}
#endif
