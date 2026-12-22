"""Video Overlay with the clocks at different rates (R-10): the preview, the by-hand mark, the
scrub bar and the sync chart all map video time to drive time as offset + video time x rate."""

import pytest

pytest.importorskip("playwright")

from playwright.sync_api import Page, expect  # noqa: E402
from test_overlay_ui import make_video, needs_ffmpeg, open_both, overlay  # noqa: E402,F401  (overlay: the fixture)


@needs_ffmpeg
def test_a_clock_rate_moves_the_drive_time_along_the_video(overlay: Page, tmp_path):  # noqa: F811
    open_both(overlay, make_video(tmp_path / "phone.mp4"))
    expect(overlay.locator("#offset")).to_have_text("2:20.00")
    # The drive's clock half as fast again as the video's (far more than a real one, to see it).
    overlay.evaluate("window.overlay.state.rate = 1.5; window.overlay.setOffset(140)")
    overlay.evaluate("window.overlay.seek(4)")
    expect(overlay.locator("#drive-clock")).to_have_text("2:26.0")
    # By hand: this frame (4 s in) was 2:31.4 into the drive: the offset is for the video's start.
    overlay.click(".by-hand summary")
    overlay.fill("#mark-time", "2:31.4")
    overlay.click("#mark-apply")
    expect(overlay.locator("#offset")).to_have_text("2:25.40")
    expect(overlay.locator("#drive-clock")).to_have_text("2:31.4")
    # The drive's span on the scrub bar ends where the drive ends, in video time.
    covered = overlay.evaluate("""async () => {
      const { videoTime } = await import('/static/overlay/sync.js');
      const s = window.overlay.state;
      return [videoTime(s, s.drive.duration), (s.drive.duration - s.offset) / 1.5];
    }""")
    assert abs(covered[0] - covered[1]) < 1e-9
    # A new auto sync of this (telemetry-free) video: back to one offset, rate 1.
    overlay.click("#auto-sync")
    expect(overlay.locator("#offset")).to_have_text("2:20.00")
    assert overlay.evaluate("window.overlay.state.rate") == 1
