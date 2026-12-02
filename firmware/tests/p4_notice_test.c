/* Real notification-lifecycle regression: appear -> show -> disappear.
 * The follow completion/error text is a notification: it must be dismissible
 * by input, fade after the done hold, and never survive the next turn. */
#include <assert.h>
#include <string.h>
#include "pet_p4_view.h"

static pet_p4_runtime_state_t state;

static void prepare_done_notice(void) {
  memset(&state, 0, sizeof(state));
  strcpy(state.screen_page, "main");
  strcpy(state.active_agent, "openchamber");
  strcpy(state.current_state, "done");
  strcpy(state.current_status, "done");
  strcpy(state.current_event, "opencode_turn_done");
  strcpy(state.current_title, "OpenChamber");
  strcpy(state.current_speech, "已完成");
}

int main(void) {
  pet_p4_view_model_t v;

  /* The notification fades after six seconds; Session cards keep their own
   * sixty-second terminal lifetime. */
  assert(PET_P4_NOTICE_HOLD_MS == 6000ULL);
  assert(PET_P4_DONE_HOLD_MS == 60000ULL);

  /* Appear at the round end: the completion text is visible and dismissible. */
  prepare_done_notice();
  assert(pet_p4_view_notice_active(&state));
  pet_p4_build_view_model(&state, &v);
  assert(v.show_bubble && !strcmp(v.body, "已完成"));

  /* Disappear on tap/button: dismissing hides the notification text and
   * returns the pet to its idle presentation. */
  unsigned long long update = state.last_update_ms;
  pet_p4_view_dismiss_notice(&state);
  assert(!pet_p4_view_notice_active(&state));
  pet_p4_build_view_model(&state, &v);
  assert(strcmp(v.body, "已完成") != 0);
  assert(state.done_until_ms == 0 && state.last_update_ms > update);
  assert(!strcmp(state.current_state, "idle"));
  /* Dismiss is idempotent: the notice never stacks back. */
  pet_p4_view_dismiss_notice(&state);
  assert(!pet_p4_view_notice_active(&state));
  pet_p4_build_view_model(&state, &v);
  assert(strcmp(v.body, "已完成") != 0);

  /* Disappear on timeout: the done hold fades the notice at its deadline and
   * not a poll earlier. */
  prepare_done_notice();
  state.done_until_ms = 100000ULL + PET_P4_DONE_HOLD_MS;
  pet_p4_view_expire_done_hold(&state, 100000ULL + PET_P4_DONE_HOLD_MS - 1);
  assert(pet_p4_view_notice_active(&state));
  pet_p4_view_expire_done_hold(&state, 100000ULL + PET_P4_DONE_HOLD_MS);
  assert(!pet_p4_view_notice_active(&state));
  assert(!strcmp(state.current_event, "done_timeout"));
  assert(!strcmp(state.current_state, "idle"));

  /* A new turn replaces the old notification text instead of stacking. */
  prepare_done_notice();
  pet_p4_build_view_model(&state, &v);
  assert(!strcmp(v.body, "已完成"));
  strcpy(state.current_state, "working");
  strcpy(state.current_status, "working");
  strcpy(state.current_event, "opencode_user");
  strcpy(state.current_speech, "正在思考");
  pet_p4_build_view_model(&state, &v);
  assert(!strcmp(v.body, "正在思考"));
  assert(!pet_p4_view_notice_active(&state));

  /* A question for the user is never dismissed silently. */
  memset(&state, 0, sizeof(state));
  strcpy(state.current_state, "waiting_user");
  strcpy(state.current_status, "waiting_user");
  strcpy(state.current_speech, "等你回复");
  assert(!pet_p4_view_notice_active(&state));

  /* Error and stopped notices are dismissible the same way. */
  memset(&state, 0, sizeof(state));
  strcpy(state.current_state, "error");
  strcpy(state.current_speech, "出错了");
  assert(pet_p4_view_notice_active(&state));
  pet_p4_view_dismiss_notice(&state);
  assert(!pet_p4_view_notice_active(&state));
  memset(&state, 0, sizeof(state));
  strcpy(state.current_state, "stopped");
  strcpy(state.current_speech, "已停止");
  assert(pet_p4_view_notice_active(&state));

  /* Terminal metadata without text is not a notice: the Session card carries
   * it and there is nothing on screen to dismiss. */
  memset(&state, 0, sizeof(state));
  strcpy(state.current_state, "done");
  strcpy(state.current_status, "done");
  assert(!pet_p4_view_notice_active(&state));

  /* A realtime conversation owns the screen; its captions are not notices. */
  memset(&state, 0, sizeof(state));
  strcpy(state.current_state, "done");
  strcpy(state.current_speech, "已完成");
  strcpy(state.conversation_state, "speaking");
  strcpy(state.conversation_name, "Pet");
  strcpy(state.conversation_text, "对话字幕");
  assert(!pet_p4_view_notice_active(&state));
  return 0;
}
