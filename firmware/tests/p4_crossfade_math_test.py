"""Cross-fade blend math and state-machine contract.

Covers:
  - pet_fade_pixel / pet_fade_pixel_ref5 agree within 0 error (native-unit path)
  - pet_fade_pixel_ref8 / pet_fade_pixel agree within 1 LSB tolerance
  - pet_fade_blend_rows end-to-end (w=0 is copy, w=32 is new frame passthrough)
  - pet_fade_observe state-machine transitions
  - pet_fade_weight timing arithmetic (250 ms window, 33 ms lead)

No RTOS, heap, PPA or renderer globals are exercised.
"""
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def compile_run(tmp_path, code, name):
    source = tmp_path / (name + ".c")
    source.write_text(code)
    exe = tmp_path / name
    subprocess.run(
        [
            "cc", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
            "-Wno-unused-function",
            "-fsanitize=address,undefined",
            "-I", str(ROOT / "main"),
            str(source), "-o", str(exe),
        ],
        check=True,
    )
    subprocess.run([str(exe)], check=True, timeout=35)


PREAMBLE = r"""
#include <assert.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
/* pet_p4_fade.h is pure inline math; no RTOS or renderer deps. */
#include "pet_p4_fade.h"

static int abs_int(int x) { return x < 0 ? -x : x; }

/* ---- verbatim pre-SIMD reference (pet_p4_fade.h before the vector kernel) ---- */
#define REF_FADE_SPREAD_MASK 0x07E0F81FU
static uint16_t ref_pixel(uint16_t from, uint16_t to, unsigned w) {
    uint32_t f = ((uint32_t)from | ((uint32_t)from << 16)) & REF_FADE_SPREAD_MASK;
    uint32_t t = ((uint32_t)to | ((uint32_t)to << 16)) & REF_FADE_SPREAD_MASK;
    uint32_t m = ((t * w + f * (32u - w)) >> 5) & REF_FADE_SPREAD_MASK;
    return (uint16_t)(m | (m >> 16));
}
static void ref_blend_rows(uint16_t *dst, const uint16_t *from, size_t pixels, unsigned w) {
    if (!dst || !from || w >= 32u) return;
    if (w == 0) { memcpy(dst, from, pixels * sizeof(*dst)); return; }
    for (size_t i = 0; i < pixels; i++) dst[i] = ref_pixel(from[i], dst[i], w);
}

/* ---- lane-exact C model of the PIE register flow in pet_p4_fade_pie.inc ----
 * Mirrors the esp.* instruction sequence 1:1 with 16-bit lane truncation:
 * vmul.s16/vadd.s16 as wrapping u16 ops (all products stay <= 2016, so the
 * saturating and wrapping modes agree), vsld.16/vsrd.16 as u16 lane shifts,
 * andq/orq as u16 lane logic. */
static void vec_model_rows(uint16_t *dst, const uint16_t *from, size_t pixels, unsigned w) {
    const uint16_t W = (uint16_t)w, NW = (uint16_t)(PET_FADE_STEPS - w), GM = 0x07E0u;
    for (size_t blk = 0; blk < pixels; blk += 8) {
        for (int j = 0; j < 8; ++j) {
            uint16_t to = dst[blk + (size_t)j], fr = from[blk + (size_t)j];
            uint16_t acc, q1;
            uint16_t out = 0;
            /* red: q0 = from >> 11, q1 = to >> 11, field ((acc >> 5) << 11) */
            uint16_t f = (uint16_t)(fr >> 11), t = (uint16_t)(to >> 11);
            acc = (uint16_t)((uint16_t)(t * W) + (uint16_t)(f * NW));
            q1 = (uint16_t)(acc >> 5);
            q1 = (uint16_t)(q1 << 11);
            out = (uint16_t)(out | q1);
            /* green: (x & 0x07E0) >> 5, field (acc & 0x07E0) */
            f = (uint16_t)((uint16_t)(fr & GM) >> 5);
            t = (uint16_t)((uint16_t)(to & GM) >> 5);
            acc = (uint16_t)((uint16_t)(t * W) + (uint16_t)(f * NW));
            q1 = (uint16_t)(acc & GM);
            out = (uint16_t)(out | q1);
            /* blue: (x << 11) >> 11, field (acc >> 5) */
            f = (uint16_t)(((uint16_t)(fr << 11)) >> 11);
            t = (uint16_t)(((uint16_t)(to << 11)) >> 11);
            acc = (uint16_t)((uint16_t)(t * W) + (uint16_t)(f * NW));
            q1 = (uint16_t)(acc >> 5);
            out = (uint16_t)(out | q1);
            dst[blk + (size_t)j] = out;
        }
    }
}

static uint32_t rng_state = 0x9e3779b9u;
static uint32_t rng_next(void) {
    rng_state ^= rng_state << 13;
    rng_state ^= rng_state >> 17;
    rng_state ^= rng_state << 5;
    return rng_state;
}
"""


def test_blend_pixel_native_matches_reference(tmp_path):
    """pet_fade_pixel and pet_fade_pixel_ref5 must produce identical outputs."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    /* Spot-check a range of from/to/w combinations. */
    uint16_t samples[] = {0x0000, 0xFFFF, 0xF800, 0x07E0, 0x001F, 0x8410, 0x4208};
    for (int fi = 0; fi < 7; fi++) {
        for (int ti = 0; ti < 7; ti++) {
            for (unsigned w = 0; w <= PET_FADE_STEPS; w++) {
                uint16_t ref = pet_fade_pixel_ref5(samples[fi], samples[ti], w);
                uint16_t fast = pet_fade_pixel(samples[fi], samples[ti], w);
                if (ref != fast) {
                    printf("FAIL from=0x%04x to=0x%04x w=%u ref=0x%04x fast=0x%04x\n",
                           samples[fi], samples[ti], w, ref, fast);
                    return 1;
                }
            }
        }
    }
    return 0;
}
""", "fade_pixel_ref5")


def test_blend_pixel_ref8_within_tolerance(tmp_path):
    """pet_fade_pixel must stay within 1 LSB of the 8-bit alpha reference path."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    uint16_t samples[] = {0x0000, 0xFFFF, 0xF800, 0x07E0, 0x001F, 0x8410};
    for (int fi = 0; fi < 6; fi++) {
        for (int ti = 0; ti < 6; ti++) {
            for (unsigned alpha = 0; alpha <= 255; alpha++) {
                uint16_t ref8 = pet_fade_pixel_ref8(samples[fi], samples[ti], (uint8_t)alpha);
                unsigned w5 = pet_fade_alpha5((uint8_t)alpha);
                uint16_t fast = pet_fade_pixel(samples[fi], samples[ti], w5);
                if (!pet_fade_pixel_close(ref8, fast, 1)) {
                    printf("FAIL from=0x%04x to=0x%04x alpha=%u ref8=0x%04x fast=0x%04x\n",
                           samples[fi], samples[ti], alpha, ref8, fast);
                    return 1;
                }
            }
        }
    }
    return 0;
}
""", "fade_pixel_ref8")


def test_blend_rows_identity_at_w0_and_w32(tmp_path):
    """w=0 must copy from[], w>=PET_FADE_STEPS must leave dst[] unchanged."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    uint16_t from[8] = {0x1234, 0xABCD, 0xF800, 0x07E0, 0x001F, 0x8410, 0x4208, 0x0001};
    uint16_t to[8]   = {0xFFFF, 0x0000, 0x07E0, 0xF800, 0x8410, 0x001F, 0xABCD, 0x1234};
    uint16_t dst[8];

    /* w=0: result must equal from[] */
    memcpy(dst, to, sizeof(dst));
    pet_fade_blend_rows(dst, from, 8, 0);
    for (int i = 0; i < 8; i++) assert(dst[i] == from[i]);

    /* w=PET_FADE_STEPS (32): result must equal to[] (unchanged) */
    memcpy(dst, to, sizeof(dst));
    pet_fade_blend_rows(dst, from, 8, PET_FADE_STEPS);
    for (int i = 0; i < 8; i++) assert(dst[i] == to[i]);

    return 0;
}
""", "fade_rows_identity")


def test_state_machine_armed_then_running(tmp_path):
    """pet_fade_observe → pet_fade_presented → pet_fade_weight lifecycle."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    pet_fade_t f;
    pet_fade_reset(&f);
    uint8_t w = 0;

    /* First clip: no previous frame, observe must NOT request a snapshot. */
    assert(!pet_fade_observe(&f, "/clip/idle.default.mjpeg", 1000, false, false));
    assert(f.phase == PET_FADE_IDLE);
    assert(!pet_fade_weight(&f, 1100, &w));

    /* Still same clip: no switch. */
    assert(!pet_fade_observe(&f, "/clip/idle.default.mjpeg", 1000, false, true));
    assert(f.phase == PET_FADE_IDLE);

    /* Switch to new clip with valid previous frame: must request snapshot. */
    assert(pet_fade_observe(&f, "/clip/idle.jumping.mjpeg", 2000, false, true));
    assert(f.phase == PET_FADE_ARMED);

    /* A second switch before the first new frame is drawn must NOT snapshot again. */
    assert(!pet_fade_observe(&f, "/clip/idle.default.mjpeg", 3000, false, true));
    assert(f.phase == PET_FADE_ARMED);

    /* First new frame drawn: fade clock starts (lead subtracted). */
    pet_fade_presented(&f, 4000);
    assert(f.phase == PET_FADE_RUNNING);
    /* start_ms = 4000 - 33 = 3967 */
    assert(f.start_ms == 4000 - PET_FADE_LEAD_MS);

    /* At start (elapsed = LEAD_MS = 33 ms): weight is > 0 due to lead. */
    assert(pet_fade_weight(&f, 4000, &w));
    assert(w > 0 && w < 50);  /* 33*255/250 = 33 */

    /* At 125 ms after presented (elapsed from start_ms = 125+33 = 158 ms):
     * weight = 158*255/250 = 161. */
    assert(pet_fade_weight(&f, 4000 + 125, &w));
    assert(w >= 155 && w <= 170);

    /* At or past PET_P4_FADE_MS: fade ends, returns false. */
    assert(!pet_fade_weight(&f, f.start_ms + PET_P4_FADE_MS, &w));
    assert(f.phase == PET_FADE_IDLE);

    return 0;
}
""", "fade_state_machine")


def test_one_shot_clip_restart_triggers_new_fade(tmp_path):
    """play_once=true: same path but different selection_ms must arm the fade."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    pet_fade_t f;
    pet_fade_reset(&f);

    /* Establish the first clip. */
    assert(!pet_fade_observe(&f, "/clip/touch.lick.mjpeg", 1000, true, false));
    pet_fade_presented(&f, 1050);
    uint8_t w = 0;
    /* Burn through the fade window. */
    pet_fade_weight(&f, 1050 + PET_P4_FADE_MS, &w);

    /* Same path, same selection_ms (looping): no switch. */
    assert(!pet_fade_observe(&f, "/clip/touch.lick.mjpeg", 1000, true, true));

    /* Same path but new selection (play_once restart): must snapshot. */
    assert(pet_fade_observe(&f, "/clip/touch.lick.mjpeg", 2000, true, true));
    assert(f.phase == PET_FADE_ARMED);

    return 0;
}
""", "fade_oneshot_restart")


def test_fade_cancel_stops_blend(tmp_path):
    """pet_fade_cancel must stop a running fade immediately."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    pet_fade_t f;
    pet_fade_reset(&f);
    assert(!pet_fade_observe(&f, "/clip/idle.default.mjpeg", 1000, false, false));
    assert(pet_fade_observe(&f, "/clip/idle.jumping.mjpeg", 2000, false, true));
    pet_fade_presented(&f, 2050);
    uint8_t w = 0;
    assert(pet_fade_weight(&f, 2100, &w));
    assert(w > 0);
    pet_fade_cancel(&f);
    assert(!pet_fade_weight(&f, 2100, &w));
    assert(f.phase == PET_FADE_IDLE);
    return 0;
}
""", "fade_cancel")


def test_blend_rows_matches_pre_simd_implementation_on_random_inputs(tmp_path):
    """The refactored pet_fade_blend_rows must stay byte-identical to the
    pre-SIMD loop over random rows, weights and lengths."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    enum { N = 97 };
    static uint16_t a[N], b[N], from[N];
    for (unsigned round = 0; round < 40000; ++round) {
        const unsigned n = 1 + (rng_next() % N);
        for (unsigned i = 0; i < N; ++i) {
            from[i] = (uint16_t)rng_next();
            a[i] = b[i] = (uint16_t)rng_next();
        }
        const unsigned w = rng_next() % 35u; /* covers 0, 1..31, 32+ early-out */
        ref_blend_rows(a, from, n, w);
        pet_fade_blend_rows(b, from, n, w);
        if (memcmp(a, b, sizeof(a)) != 0) {
            printf("FAIL round=%u n=%u w=%u\n", round, n, w);
            return 1;
        }
    }
    return 0;
}
""", "fade_rows_random_equiv")


def test_blend_rows_dispatch_chunking_matches_reference(tmp_path):
    """Every buffer alignment and length must route through the head/body/tail
    split (or the mismatch fallback) without changing a single pixel."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    enum { BASE = 256, MAXN = 40 };
    static uint16_t base_a[BASE + 16], base_b[BASE + 16], base_f[BASE + 16];
    for (unsigned d_off = 0; d_off < 8; ++d_off) {
        for (unsigned f_off = 0; f_off < 8; ++f_off) {
            for (unsigned n = 0; n <= MAXN; ++n) {
                for (unsigned wi = 0; wi < 6; ++wi) {
                    static const unsigned ws[6] = {0u, 1u, 7u, 31u, 32u, 33u};
                    const unsigned w = ws[wi];
                    for (unsigned i = 0; i < BASE + 16; ++i) {
                        base_f[i] = (uint16_t)rng_next();
                        base_a[i] = base_b[i] = (uint16_t)rng_next();
                    }
                    ref_blend_rows(base_a + d_off, base_f + f_off, n, w);
                    pet_fade_blend_rows(base_b + d_off, base_f + f_off, n, w);
                    if (memcmp(base_a, base_b, sizeof(base_a)) != 0) {
                        printf("FAIL d_off=%u f_off=%u n=%u w=%u\n", d_off, f_off, n, w);
                        return 1;
                    }
                }
            }
        }
    }
    /* One full logical frame at the production call shape (640x480). */
    enum { FRAME = 640 * 480 };
    static uint16_t frame_t[FRAME], frame_a[FRAME], frame_b[FRAME], frame_f[FRAME];
    for (unsigned i = 0; i < FRAME; ++i) {
        frame_f[i] = (uint16_t)rng_next();
        frame_t[i] = (uint16_t)rng_next();
    }
    for (unsigned w = 1; w < PET_FADE_STEPS; w += 7) {
        memcpy(frame_a, frame_t, sizeof(frame_a));
        memcpy(frame_b, frame_t, sizeof(frame_b));
        ref_blend_rows(frame_a, frame_f, FRAME, w);
        pet_fade_blend_rows(frame_b, frame_f, FRAME, w);
        if (memcmp(frame_a, frame_b, sizeof(frame_a)) != 0) {
            printf("FAIL frame w=%u\n", w);
            return 1;
        }
    }
    return 0;
}
""", "fade_rows_dispatch_chunking")


def test_pie_lane_model_is_bit_identical_to_pixel_formula(tmp_path):
    """The C model of the PIE register flow (pet_p4_fade_pie.inc) must match
    pet_fade_pixel byte-for-byte: the asm is a transcription of this model."""
    compile_run(tmp_path, PREAMBLE + r"""
int main(void) {
    enum { N = 64 };
    static uint16_t a[N], model[N], from[N];
    for (unsigned round = 0; round < 60000; ++round) {
        const unsigned w = 1 + (rng_next() % (PET_FADE_STEPS - 1));
        for (unsigned i = 0; i < N; ++i) {
            from[i] = (uint16_t)rng_next();
            a[i] = model[i] = (uint16_t)rng_next();
        }
        for (unsigned i = 0; i < N; ++i) a[i] = pet_fade_pixel(from[i], a[i], w);
        vec_model_rows(model, from, N, w);
        if (memcmp(a, model, sizeof(a)) != 0) {
            printf("FAIL round=%u w=%u\n", round, w);
            return 1;
        }
    }
    return 0;
}
""", "fade_pie_lane_model")
