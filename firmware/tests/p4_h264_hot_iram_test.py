"""The Wi-Fi 6 profiles execute from PSRAM, so the tinyH264 decode hot path is placed in
internal IRAM by a linker fragment. It targets only the project-private archive and is
enabled only by the two Wi-Fi 6 environments."""
from configparser import ConfigParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VENDOR_FRAGMENT = ('h264bsd_reconstruct', 'h264bsd_cavlc', 'h264bsd_transform', 'h264bsd_vlc',
                   'h264bsd_stream', 'h264bsd_intra_prediction')
ADDED = ('h264bsd_inter_prediction', 'h264bsd_deblocking', 'h264bsd_slice_data',
         'h264bsd_macroblock_layer', 'h264bsd_neighbour',
         'esp_h264_reconstruct', 'esp_h264_deblocking', 'esp_h264_util')


def test_fragment_keeps_the_vendor_iram_set_and_adds_the_rest_of_the_hot_path():
    lines = [l.strip() for l in (ROOT / 'main/pet_p4_h264_iram.lf').read_text().splitlines() if l.strip()]
    assert lines[:2] == ['[mapping:tinyh264_hot]', 'archive:libtinyh264_simd.a']
    assert lines[2] == 'entries:'
    assert set(lines[3:]) == {f'{name} (noflash)' for name in VENDOR_FRAGMENT + ADDED}
    # Only archive members that exist in the reviewed tinyH264 1.5.0 archives are named.
    assert not any('*' in l for l in lines)


def test_fragment_is_wired_only_through_the_wifi6_option():
    cmake = (ROOT / 'main/CMakeLists.txt').read_text()
    gate = ('if("$ENV{PET_P4_SYSTEM_WIFI}" STREQUAL "1" AND "$ENV{PET_P4_H264_HOT_IRAM}" STREQUAL "1")\n'
            '  set(h264_iram_fragment "${CMAKE_CURRENT_LIST_DIR}/pet_p4_h264_iram.lf")')
    assert gate in cmake
    assert cmake.index(gate) < cmake.index('idf_component_register(') < cmake.index('LDFRAGMENTS\n    ${h264_iram_fragment}')
    script = (ROOT / 'scripts/platformio_add_p4_toolchain.py').read_text()
    assert 'env["ENV"]["PET_P4_H264_HOT_IRAM"] = env.GetProjectOption("custom_p4_h264_hot_iram", "0")' in script
    config = ConfigParser(interpolation=None, strict=False)
    config.read(ROOT / 'platformio.ini')
    enabled = sorted(s for s in config.sections() if config[s].get('custom_p4_h264_hot_iram') == '1')
    assert enabled == ['env:esp32_p4_wifi6_system_settings_v1', 'env:esp32_p4_wifi6_system_settings_v3']
    assert config['DEFAULT'].get('custom_p4_h264_hot_iram') is None
