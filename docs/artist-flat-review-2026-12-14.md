# Artwork preview before PSD

The production history audit read all 133 reviewer messages (54 orders), 16 buyer/staff messages, 5 after-sale records and 109 archived failures as of 2026-12-14 00:58 Asia/Shanghai. Categories overlap: missing/occluded/full-canvas 49, geometry/perspective 42, layers/background/transparency 29, lettering 24, explicit blur 21. These include test orders and are not customer complaint rates. Full local audit: `/Users/andy/Documents/zaomeng/ui-audit/2026-12-14-画师流程/全部生产审核历史复盘.md`.

Changes:
- Reviewer recommends reconstructing/redrawing first, with uncertain areas documented. Asking the buyer for a clearer photo opens buyer chat as the second option and never auto-sends.
- Worker claims opt in with `twoStage:true`. Legacy workers cannot claim jobs already in this protocol.
- Flat PNG + comparison + review evidence are archived before any PSD work. Reviewer `plate` approval queues PSD assembly using the exact approved PNG and saved source assets.
- A new brief or revision invalidates approval. Final delivery still requires PSD approval; internal flat drafts are not buyer deliveries.
- Approved-stage artwork cannot be regenerated, and PSD composite pixels are checked against the approved image. Large PNG uploads remain lossless.

Verification: 34 Python mock regression tests, isolated MySQL flat/public-API/legacy/after-sale suites, desktop/mobile UI fixture checks and production build passed. No paid generation or live Photoshop output was produced by these tests; image-quality improvement remains unmeasured.

Release status: NOT deployed. Production remains e2757a7. Last preflight had five queued/processing jobs. Do not overwrite/restart the live Mac worker mid-job. Website and `/Users/andy/Library/Application Support/ZaomengProduction/worker-code-ten` must both be updated with backups once idle. The main development checkout still has older incomplete flat-workflow code; use this isolated branch as source of truth for this feature. Keep the existing live worker recovery/NB3 patches included here.
