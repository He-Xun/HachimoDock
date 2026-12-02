/* Pure clip-timeline arithmetic for the native H.264 prefetch path. No RTOS,
 * heap, locks or codec calls: the host tests run this exact code. */
#pragma once
#include <stdbool.h>
#include <stdint.h>

/* A decoded frame behind the clip clock by at least this many frames is stale. */
#define PET_H264_CATCHUP_MIN_LAG_FRAMES 2
/* Stale frames skip the pack only while the screen was refreshed this recently,
 * so catching up can never freeze the picture. */
#define PET_H264_CATCHUP_MAX_PRESENT_GAP_MS 150U
/* Bounds one worker job so cancellation and reset stay one decode away. */
#define PET_H264_CATCHUP_MAX_DECODES 6U

typedef struct {
  uint64_t first_ms, last_present_ms, duration_ms;
  int frames;
} pet_h264_timeline_t;

/* The frame due on the clip timeline. A slow decoder drops frames to catch up
 * and never stretches the clip. Zero until frame 0 was presented. */
static inline int pet_h264_timeline_due(const pet_h264_timeline_t *t, uint64_t now_ms) {
  if (!t || t->frames <= 0 || !t->duration_ms || !t->first_ms || now_ms < t->first_ms) return 0;
  uint64_t due = (now_ms - t->first_ms) * (uint64_t)t->frames / t->duration_ms;
  return due >= (uint64_t)t->frames ? t->frames - 1 : (int)due;
}

/* A freshly decoded frame is stale: decode on instead of paying for the pack.
 * The stream is a P-frame chain (one IDR), so every frame is still decoded in
 * order; only the pack and the presentation of a stale frame are skipped. */
static inline bool pet_h264_timeline_skip_pack(const pet_h264_timeline_t *t, int decoded,
    uint64_t now_ms, unsigned decodes_in_job) {
  if (!t || t->frames <= 0 || !t->first_ms || decoded >= t->frames - 1) return false;
  if (pet_h264_timeline_due(t, now_ms) - decoded < PET_H264_CATCHUP_MIN_LAG_FRAMES) return false;
  if (!t->last_present_ms || now_ms < t->last_present_ms
      || now_ms - t->last_present_ms >= PET_H264_CATCHUP_MAX_PRESENT_GAP_MS) return false;
  return decodes_in_job < PET_H264_CATCHUP_MAX_DECODES;
}
