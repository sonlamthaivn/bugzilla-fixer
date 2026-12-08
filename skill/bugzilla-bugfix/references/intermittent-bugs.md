# Intermittent and hard-to-reproduce bugs

For bugs flagged `intermittent` (the report says it happened once, sometimes, randomly, or could not be reproduced) and for bugs without usable steps where the video shows a single occurrence.

Two rules frame everything: not reproducing is not "not a bug", so never wontfix for that reason; and a guess is not a fix, so only mark fixed what you can explain. Most "only sometimes" bugs have a precise mechanism in the code. Hunt for that mechanism instead of trying to repeat the tester's luck by hand.

Spend effort by impact. Crashes, freezes, stuck input, lost progress, currency or purchases deserve the full procedure. A cosmetic glitch seen once gets one pass through steps 1 and 2; if nothing shows up, park it (step 4).

## 1. Squeeze the evidence

- Read every comment and field: device, OS, platform, build, time; above all, what the player did just before the symptom.
- Video: make a dense sheet around the moment, `frames <video> --every 0.25 --start <t-3> --end <t+2>`. Look for taps during transitions, popups arriving late, returns from an ad or the sidebar, app switching, loading spinners, and debug overlays (FPS, vConsole logs).
- History: `git log --since=<bug date> -- <files of the feature>` and `git log -S<symbol>`. The bug may already be fixed, or a later change may have introduced it. For a reopened bug, find what the last fix did not cover.

## 2. Find the window in the code

Trace the symptom's code path and check the usual mechanisms of "only sometimes":

- Async gaps: loads (prefabs, bundles, network, SDK, ads, cloud save) whose callback runs after the screen changed, with no staleness check or cancel on close.
- Leftovers: timers, schedules, tweens and event listeners not cleared on close or scene change; listeners added on every enable and never removed ("sau vài lần" bugs).
- Re-entrancy: double taps, the same event firing twice, two popups opening at once, a missing busy or once guard.
- State: flags saved too early or too late, first-session or first-day logic, day rollover and timezone, new versus returning players, debug resets, local versus cloud save conflicts.
- Lifecycle: the app hidden and shown (`tiktok-hide`/`tiktok-show`, `EVENT_HIDE`/`EVENT_SHOW`) or an ad or sidebar return in the middle of a flow.
- Environment: slow devices and networks widen race windows; low memory reloads textures; aspect ratios and notches; Android versus iOS webviews; platform client versions.
- Randomness: random levels, opponents or rewards; forcing the value reproduces it.
- Accumulation over a long session: pools, nodes, listeners, memory.

Write each candidate as "the symptom appears if X happens while Y" and rank the candidates by the evidence.

## 3. Reproduce on purpose

Turn the best candidate into a repeatable check in the repo's own style: an offline script or test with forced timing (a delayed mock load, an event fired twice, hide/show in the middle, a callback arriving after close), or exact manual steps with forced conditions (debug delay, throttled network). If the check shows the symptom, the bug is understood. Fix the whole defect class (for example, every callback of that loader gets the staleness check) and keep the check as a regression test.

## 4. Decide

- **fixed**: the mechanism is proven by a check, or the code defect certainly produces the symptom. The comment names the trigger, what happens now, and how to try it.
- **needinfo**: nothing proven yet, but details could reveal it. Ask targeted questions (template below) and list the conditions you suspect so the tester can try them on purpose. If you also added behaviour-preserving hardening for a plausible but unproven cause (a guard, a staleness check, clearing a timer), say so in the report and still use needinfo, not fixed. Hardening that changes behaviour is an **ask**.
- **later**: low impact, seen once, and steps 1 and 2 found nothing. Crashes, freezes, stuck input and losses of progress, currency or purchases never go to later this way; use needinfo, or ask.
- **ask**: the tester already answered a NeedInfo and the bug still cannot be reproduced, or a diagnostic is needed. Offer the options: keep it later, add a diagnostic log (below), or close it as WORKSFORME (only where the server has that resolution, and never without the user's consent).

## Diagnostics

When evidence stays thin on a high-impact bug, propose (as an ask) a small log in the suspected path: printed to the console that testers already capture (vConsole), enabled only in debug or test builds, and with a recognisable prefix such as `[BUG17674]`. Never add tracking, network calls or personal data for this.

## Comments (Vietnamese)

- fixed: "Đã sửa: lỗi xảy ra khi bấm Battle lúc popup Add Shortcut đang tải, nên popup hiện đè lên màn chơi. Giờ popup tải muộn sẽ bị bỏ qua. Có thể thử bằng cách bấm Battle ngay khi vừa về Home."
- needinfo: "Cần thêm thông tin: đã kiểm tra luồng nhận thưởng nhưng chưa tái hiện được. Bạn cho biết giúp: (1) gặp bao nhiêu lần trên bao nhiêu lần thử; (2) thao tác ngay trước khi lỗi (vừa xem quảng cáo, chuyển app ra nền, mạng yếu…); (3) thiết bị, hệ điều hành, phiên bản TikTok; (4) video quay cả vài giây trước khi lỗi, kèm ảnh log vConsole nếu có. Có thể thử: bấm Claim ngay khi quảng cáo vừa đóng."
- later: "Để lại theo dõi: mới gặp một lần, chưa tái hiện được và chưa thấy nguyên nhân trong code. Nếu gặp lại, bạn reopen kèm video và log vConsole."
