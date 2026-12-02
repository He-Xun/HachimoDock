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

