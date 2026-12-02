"""Actual C follow-notice lifecycle; synthetic only, no SDK/board/provider calls."""
from pathlib import Path
import os
import subprocess
ROOT=Path(__file__).resolve().parents[1]
PRODUCTION=Path(os.environ.get("PET_FW_STATUS_PRODUCTION_ROOT",ROOT))
def test_follow_notice_appears_and_disappears(tmp_path):
    binary=tmp_path/"pet-notice-only"
    subprocess.run(["cc","-std=c11","-Wall","-Wextra","-Werror",
        "-I",str(PRODUCTION/"main"),str(ROOT/"main/pet_p4_view.c"),
        str(PRODUCTION/"main/pet_p4_conversation.c"),str(ROOT/"tests/p4_notice_test.c"),
        "-o",str(binary)],check=True)
    subprocess.run([str(binary)],check=True)
