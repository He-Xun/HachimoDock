"""Frame advance must follow the clip clock, so a slow decoder drops frames and never
plays a clip in slow motion. The production selector and timeline arithmetic are
compiled unchanged; only the decoder/LCD cadence is simulated. No RTOS, USB or sound."""
from pathlib import Path

from p4_h264_prefetch_test import compile_run

ROOT = Path(__file__).resolve().parents[1]


def test_target_frame_follows_the_clip_clock_and_never_lags_behind_it(tmp_path):
    compile_run(tmp_path, r'''
#include <assert.h>
#include "pet_p4_behavior.c"
/* Catalog lookups are not part of frame selection. */
int pet_p4_asset_catalog_find_exact(const pet_p4_asset_catalog_t *c, const char *f) { (void)c; (void)f; return -1; }
int pet_p4_asset_catalog_count_prefix(const pet_p4_asset_catalog_t *c, const char *p) { (void)c; (void)p; return 0; }
int pet_p4_asset_catalog_nth_prefix(const pet_p4_asset_catalog_t *c, const char *p, int n) { (void)c; (void)p; (void)n; return -1; }

int main(void) {
    pet_p4_behavior_t view;
    pet_p4_behavior_init(&view);
    /* durationMs source: 121 frames in 5041 ms. */
    pet_p4_behavior_presented_video_frame(&view, 0, 1000);
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 1000) == 0);
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 1000 + 2520) == 60);
    /* One slow LCD submission cannot hold the target one frame after the last. */
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 1000 + 4000) == 96);
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 1000 + 5041) == 120);
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 1000 + 60000) == 120);
    /* A clock that moves backwards never selects an earlier frame than 0. */
    assert(pet_p4_behavior_video_target_frame(&view, 121, 5041, 900) == 0);

    /* fps/frame-duration sources reach the same selector through the duration. */
    pet_p4_behavior_init(&view);
    pet_p4_behavior_presented_video_frame(&view, 0, 0);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 5066, 2533) == 38);
    assert(pet_p4_behavior_video_target_frame(&view, 1, 5000, 4000) == 0);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 0, 4000) == 0);

    /* A looping clip restarts only after its tail was shown; before that it parks on it. */
    pet_p4_behavior_init(&view);
    pet_p4_behavior_presented_video_frame(&view, 0, 1000);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 5000, 7000) == 75);
    pet_p4_behavior_presented_video_frame(&view, 75, 7000);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 5000, 7100) == 0);
    pet_p4_behavior_presented_video_frame(&view, 0, 7110);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 5000, 7110) == 0);
    assert(pet_p4_behavior_video_target_frame(&view, 76, 5000, 7110 + 2500) == 38);
    return 0;
}
''', 'catchup_selector')


def test_a_slow_decoder_still_plays_a_five_second_clip_in_about_five_seconds(tmp_path):
    compile_run(tmp_path, r'''
#include <assert.h>
#include <stdio.h>
#include "pet_p4_h264_timeline.h"

/* The prefetch pipeline in miniature: one decode per job, the render thread takes a
 * finished frame on its next 34 ms tick and then offers the following frame.
 * `d` is the decode time, `p` the worker pack time. Returns wall ms of one pass. */
static unsigned play(int frames, uint64_t duration_ms, unsigned d, unsigned p, bool catchup,
    unsigned *skipped_out, unsigned *shown_out) {
    pet_h264_timeline_t line = {0};
    uint64_t now = 100000, first = 0;
    int decoded = -1, shown = -1;
    unsigned skipped = 0, shown_count = 0;
    uint64_t ready_at = 0;
    int ready_frame = -1;
    int next = 0;
    bool job = true;
    uint64_t job_start = now;
    for (; shown < frames - 1 && now < 100000 + 120000; now += 34) {
        if (job) {
            /* Resolve the worker job started at job_start. */
            uint64_t t = job_start + d;
            decoded = next;
            for (unsigned n = 1; catchup && pet_h264_timeline_skip_pack(&line, decoded, t, n); n++) {
                t += d;
                decoded++;
                skipped++;
            }
            ready_at = t + p;
            ready_frame = decoded;
            job = false;
        }
        if (ready_frame >= 0 && ready_at <= now) {
            shown = ready_frame;
            shown_count++;
            if (!first) first = now;
            line = (pet_h264_timeline_t){.first_ms = first, .last_present_ms = now,
                .duration_ms = duration_ms, .frames = frames};
            ready_frame = -1;
            next = shown + 1;
            job = shown < frames - 1;
            job_start = now;
        }
    }
    *skipped_out = skipped;
    *shown_out = shown_count;
    return (unsigned)(now - first);
}

int main(void) {
    const struct { int frames; uint64_t ms; } clips[] = {{121, 5041}, {76, 5000}, {225, 15000}};
    const struct { unsigned d, p; } speeds[] = {{37, 29}, {41, 30}, {60, 45}, {85, 63}};
    for (unsigned c = 0; c < 3; c++) {
        for (unsigned s = 0; s < 4; s++) {
            unsigned skipped = 0, shown = 0;
            unsigned old_ms = play(clips[c].frames, clips[c].ms, speeds[s].d, speeds[s].p, false, &skipped, &shown);
            unsigned new_ms = play(clips[c].frames, clips[c].ms, speeds[s].d, speeds[s].p, true, &skipped, &shown);
            printf("frames=%d clip=%llums d=%u p=%u without=%ums with=%ums skipped=%u shown=%u\n",
                clips[c].frames, (unsigned long long)clips[c].ms, speeds[s].d, speeds[s].p, old_ms, new_ms, skipped, shown);
            /* Catch-up never makes a clip longer, never freezes it and always ends on the tail. */
            assert(new_ms <= old_ms);
            assert(shown >= 2);
            /* The stream is a P-frame chain, so every frame must still be decoded. The
             * floor is the pure decode time; catch-up must stay within the pack and tick
             * overhead of that floor (a 34 ms LCD tick plus one pack per shown frame),
             * and a decoder that can keep up closes the clip to its real length. */
            uint64_t floor_ms = (uint64_t)speeds[s].d * clips[c].frames;
            uint64_t target_ms = floor_ms > clips[c].ms ? floor_ms : clips[c].ms;
            assert(new_ms <= target_ms + (uint64_t)shown * (speeds[s].p + 34) + 400);
            if (floor_ms * 100 <= clips[c].ms * 80) assert(new_ms <= clips[c].ms * 12 / 10);
        }
    }
    return 0;
}
''', 'catchup_pipeline')

def test_a_job_decodes_at_most_the_configured_number_of_frames(tmp_path):
    compile_run(tmp_path, r"""
#include <assert.h>
#include "pet_p4_h264_timeline.h"

int main(void) {
    /* 6 is the shipped bound (r321-early-offer): cap 2 was measured and rejected
     * (speed traded for a little smoothness the model wall cannot pay back). */
    assert(PET_H264_CATCHUP_MAX_DECODES == 6U);
    /* 1 s into a 2 s, 20 frame clip the screen is fresh and frame 1 is 9 frames late. */
    pet_h264_timeline_t line = {.first_ms = 1000, .last_present_ms = 1980, .duration_ms = 2000, .frames = 20};
    assert(pet_h264_timeline_skip_pack(&line, 1, 2000, 1));
    assert(!pet_h264_timeline_skip_pack(&line, 2, 2000, PET_H264_CATCHUP_MAX_DECODES));
    for (unsigned n = PET_H264_CATCHUP_MAX_DECODES; n < 40; ++n) assert(!pet_h264_timeline_skip_pack(&line, 2, 2000, n));
    return 0;
}
""", 'catchup_cap')
