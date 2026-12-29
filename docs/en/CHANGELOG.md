# Changelog

**English** ｜ [简体中文](../../CHANGELOG.md)
<!-- i18n-slot: append new-language links on the line above; convention: .dockmaster/conventions/docs-writing.md -->

This file records ModelDock's version history. The format follows [Keep a Changelog](https://keepachangelog.com/en-US/1.1.0/).

## [Unreleased]

### Improved

- **Removed the ci-autofix auto-repair bot**: the bot watched for failing test runs on the main branches and attempted automated fixes via a PR — over its entire lifetime it never produced a single fix PR, because every main-branch test failure was an infrastructure issue (mac build runners cancelled for capacity), leaving nothing for code to fix; each misfire only spent model-call budget and added red noise to the Actions page. The three regression gates (feature-branch full-suite merge gate, layered PR review, "no green, no tag" releases) are unaffected.

### Fixed

- **Service health no longer counts "routed to a service that lacks the model" failures as the service being broken**: when a client request is automatically switched to a service whose catalog doesn't include the requested model, the upstream "model not found" error used to be recorded against that service — a healthy service got flagged "degraded" with another service's model in the evidence, reading as if the probe had used the wrong model. Such failures are now archived separately from real service failures and no longer affect the health verdict; a mislabeled service returns to "healthy" automatically after its next successful request.
- **Automatic failover no longer sends requests to services known not to serve the model**: when failover or a schedule window picks a substitute service whose model catalog lacks the requested model, it is now skipped in favor of the next available candidate; when no candidate can serve the model, the gateway answers with a clear "no candidate can serve the requested model" error plus a `modeldock model refresh` hint instead of forwarding the request into a guaranteed "model not found". Services the client routes to itself (default route / pinned) keep passing models through untouched — "the client owns its models" semantics unchanged.
- **Plain rate limiting is no longer misread as quota exhaustion that melts the service down for 15 minutes**: some upstreams' 429 bodies carry hint text like "see remaining quota", which the old whole-body scan took as quota exhaustion (3 strikes → meltdown, 15-minute cooldown) — a single burst of rate-limited requests could take a pinned/primary service offline entirely and switch traffic away. Classification is now field-based: bodies explicitly typed as rate limits count as ordinary rate limiting (5 strikes, 2-minute cooldown), only explicitly quota/insufficient ones count as quota; Chinese quota phrases (额度/配额/余额/欠费) are still recognized, just scoped to the message field.

## [1.9.3] - 2026-12-25

Failover gets a full round of polish: half-open meltdown recovery, confirm-to-cross-tier price gate, configurable connection-reset policy, and console interaction alignment — plus request-log column fixes and a batch of gateway/key hardening.

### Improved

- **"Model failover" now adds mappings the same way "Fallback services" does**: in the edit-service dialog, pick the source and backup models in the selection row at the bottom of the table and click "Add" — the global "Add" button in the section header is gone, and no empty placeholder row is inserted anymore (previously a stray click on "Add" left an unfinished empty row behind, and saving complained about incomplete rows).
- **Model-failover meltdown now recovers via "half-open" instead of swinging back all at once**: after the primary model's 15-minute meltdown expires, traffic no longer floods back instantly — one request per minute is let through as a probe of the primary model: on success everything recovers, and if quota is still exhausted the meltdown re-arms for another 15 minutes; meanwhile the rest of the traffic keeps riding the backup model, no longer hammering the drained upstream and polluting error logs.
- **The model-failover price warning no longer blocks adding a mapping**: picking a cross-tier backup model (or one with no known price) used to reject the save outright; now a price-gap warning is shown and you can save after confirming — click "Click again to confirm save" in the console, or add `--force` on the CLI. Without confirmation nothing is written, so the guardrail keeps its meaning; removing a mapping is no longer blocked by price gaps among the remaining entries.
- **"Connection reset" failover behavior is now configurable, with the ambiguity auditable**: when the upstream connection is reset by the peer (a "connection reset" / ECONNRESET error), the gateway still switches to the backup by default — such errors almost always happen early in the request, but occasionally after the request was already delivered, leaving a tail risk of double billing. The request log now marks such candidates as "connection reset (possibly delivered)" (distinct from an ordinary connection failure) so they can be audited afterwards; billing-sensitive setups can set `[gateway] failover_on_reset = false` for strict no-replay (resets no longer switch candidates nor retry in place; other connection errors keep switching as before). Config changes hot-apply immediately.

### Fixed

- **Request log's service / model columns now bind to the actually attempted candidate**: after the primary failed over to a backup and the request still failed in the end, the error log's "Service" and "Model" columns were pinned to the route's baseline service and default model instead of what was actually attempted last (the real candidate was only visible in the chain details); they now follow the same convention as success logs and show the last actually attempted service and the model actually sent. Historical logs are not migrated.

- **A batch of robustness hardening for the gateway and console (review close-out)**: ① per-client limits `rpm = 0` / `daily_tokens = 0` are now understood as "unlimited" (matching the concurrency cap's 0 = unlimited convention) — previously 0 acted as a zero cap and cut the client off entirely; ② upstream 429s absorbed by local backoff retries now count into the sea-state statistics — a service answering 429 on every attempt and succeeding only on retry previously showed a 0% rate-limit ratio, blinding the storm gate; ③ queued requests leave the concurrency queue immediately when their client disconnects, instead of holding their FIFO spot until timeout; ④ the console and mobile page 304 cache-negotiation responses no longer carry a "do not store" marker (which evicted the just-cached page, making the page cache work only intermittently); ⑤ Windows firewall status query and one-click allow now handle install paths containing apostrophes (a username like O'Brien previously reported "not allowed" forever and the allow always failed); ⑥ a failed config pull-import no longer burns the one-time ticket, so it can be retried in place; ⑦ usage queries reject out-of-range dates like `2026-13-45` (previously silently rolled over to a different date); ⑧ editing a service now validates "default model" against the model list just like the probe model (a dangling default model used to keep sending traffic to nonexistent models); ⑨ nearby-computer pull targets now enforce a character whitelist on addresses.
- **A batch of robustness hardening for keys and the sync chain (review close-out)**: ① audit entries for failed reads no longer flood with the sync cycle (repeated failures from the same source record once, and again after recovery), and partially-successful concurrent key writes are no longer reported as a full batch failure — later audits won't mistake already-written keys as missing; ② plaintext inline keys exported via multi-machine sync now leave an audit trail too (fingerprint only, never plaintext); ③ Windows key encryption (DPAPI) batch encrypt/decrypt now pairs output lines strictly — a security suite wrapping PowerShell and emitting one extra line could previously shift both ciphertexts so service A's key went to service B; ④ the sync key cache now records the derivation iteration count, so a future bump of encryption strength won't make upgraded machines collectively report "passphrase mismatch"; ⑤ import scanning no longer misreports existing services as "same URL and same key, skipped" while the keychain is temporarily unreadable; ⑥ a transient client version-probe failure (e.g. the command briefly held by an updater) is no longer cached for 60 seconds, which used to pin attach flows to the legacy fallback tier.
- **Multi-machine sync "Stalled" no longer misreports ordinary quiet as a fault**: "activity from other members" was previously only recorded when a member pushed config changes — while the other machine sat idle (no changes, or powered off) its activity timestamp froze, so this machine would keep an amber "Stalled" badge up indefinitely (e.g. 3 days without changes on the other end showed "stalled for 3 days") even though the link was perfectly fine. Two corrections: ① every machine now periodically writes its own liveness back to the sync target while idle (about once every 5 minutes), so "activity from other members" reflects whether members are online rather than "when the last change was"; ② "Stalled" no longer turns the sync toggle amber (back to green "On") — details live only in the panel's link-health row, so ordinary quiet such as the other machine being off or a holiday no longer looks like a failure. The link-health wording now lists both possibilities: the other machine may be offline, or the drive client may not be syncing.
- **Key audit no longer records inline plaintext keys**: a global review found that when a service's key is written directly into the config as plaintext (`key_ref = "sk-..."` — not recommended but legal), operations touching that key (such as attaching a client in direct mode) wrote the key itself verbatim into the audit log file — the audit exists for leak traceability, yet became a leak surface of its own, and defeated the encrypted key storage. Such entries now use a placeholder marker in the target field; plaintext never lands on disk (the fingerprint code is kept, so traceability is unchanged).
- **Multi-package merge no longer silently overwrites same-named but different services**: when merging multiple config packages, same-named services added independently on two machines (e.g. both called `deepseek` with different keys — a different key is a different service) used to keep only the later one; the earlier one and its route were silently dropped. The colliding package is now renamed (e.g. `deepseek-2`) and kept alongside, with both candidates visible and selectable in the preview.
- **Cloud-initiated switches are no longer misreported as sync conflicts**: when a switch dispatched via "apply to all" landed while another machine had just pushed a newer version, the route the switch created locally was treated as "local unpushed changes" — triggering a puzzling conflict-snapshot warning while the switch itself was overwritten by the remote config. Increments produced solely by applying a cloud directive are no longer misjudged as conflicts.
- **Concurrent preset writes no longer overwrite each other**: gateway sync pulls, CLI imports and console approvals of metadata-fix proposals all write `presets.json`, but each held a different lock (or none) — under concurrency the later writer overwrote the earlier, silently losing freshly imported/approved custom presets. All three writers now serialize on one lock.
- **A failed snapshot restore no longer leaves a half-restored mix**: restores used to verify-and-write file by file, so when an intermediate backup blob was corrupt, earlier files were already written back while the error claimed the restore "was aborted" — leaving the client config half old and half new, with the detach registration subsequently removed so a retry reported "not attached". All backup files are now verified before the first write begins.
- **A pinned "Next failover" now truly takes priority**: the "Next failover" slot is an explicit manual override (both config docs and the UI promise "switch to it first when the primary is down"), but the implementation fed it into the global priority/latency sort — a pinned target with no recorded latency was almost always sorted last, so an actual outage switched to something else with no way to tell why. The pinned entry is now forced to the head of the fallback chain; priority sorting applies only to the remaining automatic candidates.
- **CLI `sync pause` / `resume` now support cloud mode**: cloud-enrolled machines were told "multi-machine sync is off" when pausing/resuming (cloud mode supports the paused flag equally — the engine skips ticks on the flag regardless of how it was enrolled). `modeldock update` now declares `--clean` / `--restore` / `--check` mutually exclusive — combining them errors out clearly instead of silently executing one by implementation order (`update --check --restore` used to perform a real restore). `update --clean` no longer lists paths that never existed as "cleaned".

## [1.9.2] - 2026-12-14

Key-operation auditing and leak guards ship; usage estimates get more accurate and transparent for private alias models; quieter console refreshes and a Windows experience fix.

### Improved

- **Console status refreshes no longer disturb in-progress interactions**: With multi-machine sync enabled, the console periodically refreshes status; each refresh used to repaint the whole "Attach your AI clients" block, the add-service shortcut chips and the route dropdowns — an open dropdown could snap shut and in-progress button states were reset. These blocks are now repainted only when their content actually changes, so routine status refreshes no longer touch the rest of the page.
- **Request log now shows today only and clears daily**: The console request log used to accumulate from gateway startup, mixing entries from different days while the time column shows no date, making them hard to tell apart. It now shows today's entries only and resets automatically after midnight. Full logs (including successful requests) are still written daily to the logs/ directory and kept for 30 days — search the log files for history.
- **Usage estimates for private alias models no longer flat $0**: private deployment aliases like `hs-deepseek-flash-latest` previously always missed the exact price lookup — spend counted as $0 with no pricing hint; the lookup now falls back to **family matching**, estimating with the pricing of a same-family model and annotating "estimated at X's list price" in the usage dialog and today badge, so the basis is visible at a glance. Models still without any price get a pointer to add one via `pricing.json`.

### Added

- **Every API key operation is now audited, so leaks are traceable**: each key write, delete, and any read where the plaintext leaves ModelDock (direct-mode attach writing client configs, multi-machine sync export, etc.) lands in the operations audit log (`logs/audit-*.jsonl`) — when, which key (only a fingerprint code is recorded, **never the plaintext**), what for, and whether it came from the CLI or the background. Routine forwarding reads are not recorded (high-frequency and meaningless for leak detection); sync export records each unique key once instead of flooding the log. If a key leak is suspected, look it up by fingerprint to see when it was written and through which path it was read out.
- **Plaintext reveal and command-line key input are now guarded**: the console's edit-service 👁 button asks for confirmation before showing the saved key in plaintext (and the reveal itself is audited); `modeldock provider set-key --key <literal>` prints a leak warning (a literal key lands in shell history and the process list) and suggests `--key -` (stdin) or `--key-env` (environment variable) instead.

### Fixed

- **Console refreshes no longer flash a black console window on Windows**: with multi-machine sync or the phone console enabled, refreshing the page used to pop up a black console window for a split second (the firewall status query spawned PowerShell without a hide-window option); background queries no longer surface a host window, and the UAC prompt needed for firewall allow still appears as before.

## [1.9.1] - 2026-12-03

The "My Services" toolbar gets a full overhaul and multi-machine sync gains link health; unit input in the model table; a round of console interaction fixes.

### Improved

- **"My Services" search / sort / filter overhaul**: search previously matched only name / URL / model ID — it now covers all fields: name, URL, service ID, default model, protocol, the clients using the service, and model IDs, with space-separated multi-token AND search (e.g. `anthropic dsh` finds the intersection instantly); matched keywords are highlighted in the service name. When a search or filter is active, an "N / M services" count line with a one-click clear appears, and matches are no longer swallowed by list collapsing (previously a hit beyond the first 8 cards required clicking "Show all" to see). Sorting adds "Unhealthy first", "Usage today high→low" and "Latency fast→slow"; the filter adds "Offline", "Circuit open", "Unhealthy" and "Has failover chain", plus dynamic per-protocol and per-client options generated from the service list. Search input is debounced at 150ms, and the list is no longer rebuilt wholesale by polling when its content is unchanged. The search term, sort, filter and expanded state now persist in the local browser and survive page reloads. The toolbar itself now uses a golden-ratio three-column layout (search : sort : filter = 2.618 : 1.618 : 1) that stays on one line no matter how long the options grow.

### Added

- **Multi-machine sync gains a "link health" readout: a broken drive is no longer invisible**: once sync was on, the console only ever showed "on" — even if the drive client (say Google Drive) had stopped syncing, everything stayed green while changes silently stopped reaching other machines. The sync panel now has a **link health** row (healthy / stalled / unreachable / last attempt failed) and a **"Sync now"** button: repeated failures against the sync target turn the switch red "unreachable"; when the local folder reads/writes fine but other members have gone quiet (a stalled drive client), it shows amber "stalled" with a hint to check the drive client; and "Sync now" verifies the link on demand with the result shown inline.
- **Context / max output in the model table now accept units and one-click quick picks**: the number boxes in the console's add / edit service model table previously only took plain digits — typing `1M` or `128K` was flagged as an error; units now work directly (K/M/G are 1024-based, so `1M` = 1048576 and `128k` = 131072; `8 wan`, decimals like `0.5M`, and thousands separators are accepted too). A quick-pick strip directly below the add row (1M / 512K / 256K / 128K / 64K / 32K / 16K / 8K, descending, shared by context and max output) fills whichever input the cursor was in last. Saved values stay plain token numbers (config files and client attach are unchanged); values divisible by 1K / 1M are displayed compactly in the box (1048576 renders as `1M`), others keep the raw number.

### Fixed

- **Sync link health no longer cries wolf**: the stalled check no longer counts the machine's own pushes as "activity from other members" (a single-machine setup no longer shows a permanent "stalled for N minutes"), and is no longer triggered by a fake lineage inflated by leftover entries from old installs; the panel health row now re-renders when the state flips (no more pill saying "stalled" while the panel still says "healthy"); quiet durations render in readable units (hours past 1h, days past 1d).
- **Schedule rule delete button deletes on click again**: in the console "Schedule" panel, clicking the × icon itself previously did nothing — the actual clickable area was only the ~2px padding ring around the icon, so the row deleted only if the click landed exactly on that ring (feeling like "can't delete; occasionally works after several tries"). Clicking anywhere on the icon now removes the row; other delete buttons (e.g. in the service editor) never had the problem and are unaffected.
- **Zhipu GLM-5.3-Flash / FlashX now carry the "reasoning" tag**: both models force deep thinking on (it cannot be disabled), but the built-in catalog only tagged them "vision" — attached clients and the console now correctly recognize them as reasoning models (fixed in both Zhipu presets, bigmodel and z.ai).
- **Both Zhipu presets ship with the Responses-compatible endpoint**: Zhipu officially serves the OpenAI Responses protocol (`https://open.bigmodel.cn/api/v1` on bigmodel, `https://api.z.ai/api/v1` on z.ai); Responses-protocol clients previously had to add the endpoint manually under "Edit Service" — it now comes with the preset when adding the service.
- **glm-4.5-air removed from the bigmodel preset**: the GLM Coding Plan no longer offers this model; it remains available on the standard API, and its length metadata keeps falling back to the online model catalog, so existing configs still display correctly.
- **Dated Zhipu model ids now resolve their capabilities**: ids like `glm-5.3-flash-260828` (dots + date suffix) previously lost the "vision" tag; they now resolve by base name with context, max output, vision and reasoning all filled in. Official tier variants such as `glm-5.3-flashx-legal` are recognized as vision models too.

## [1.9.0] - 2026-11-30

Multi-machine sync goes visual and config-package imports are reshaped, rate-limit backoff no longer interrupts running tasks, Windows firewall auto-allow; the model-metadata self-evolution engine (experimental) ships; a round of probe budget and badge polish.

### Added

- **Model metadata self-evolution engine (experimental)**: model metadata (context window, capability tags) gets more accurate with real usage — a daily three-way reconciliation across the built-in catalog, the online model directory and local probe measurements produces structured proposals (old value, new value, provenance) on every conflict or stale entry, adjudicated one by one via `modeldock evolve list / show / approve / reject / prune`; every change follows "proposal → your approval → then it settles", and the app's own behavior is never modified. Defaults to confirm mode: read-only reconciliation runs automatically, while spendy context probing first issues a "pending spend" ticket (30-minute release window) awaiting your approval, with an independent monthly budget and a per-run padding clamp to prevent runaway cost (the `[evolve]` config section — see the usage guide's "Metadata self-evolution" chapter). The console panel is not shown this release; CLI and config work as usual.

### Improved

- **The console hides the "Metadata evolution" panel for now**: proposal approval itself is unchanged (CLI and engine side work as before) — the console just no longer shows this not-yet-useful section and no longer polls for it in the background. Bringing it back later needs no upgrade; it is a one-line switch.
- **Built-in model catalog gains the November flagships**: Zhipu GLM-5.4 (1M context / 128K output / vision; note its public API is not open yet — currently available only inside the GLM Coding Plan), Kimi K3.1 Pro and K3.1 Pro Highspeed (1M context / 1M output cap / vision), Alibaba qwen4-max (1M context / 128K output / vision), and MiniMax M3.1-Flash (1M context). These no longer show as "unknown" when adding a service in the console — context and max output are filled in automatically.
- **Volc Ark doubao-seed-2-1-pro / lite vision flag corrected**: both models officially support multimodal understanding (including GUI tasks), but the built-in catalog missed the "vision" capability; client input-modality declarations and the console vision checkbox now report accurately.
- **Transient upstream rate limits (429) no longer interrupt running tasks**: on a 429, the gateway now waits briefly and retries the same provider first (honoring `Retry-After` when present, backing off 1s / 2s otherwise, up to 2 retries shared across the whole fallback chain) before switching — a single transient 429 used to switch immediately, and if the backup didn't host the model the task died outright with "Unsupported model". Quota-exhaustion 429s (额度 / 配额 / 余额 / 欠费 markers) are never retried and switch as before, so bills don't get amplified; the budget is tunable via `[gateway] rate_limit_retries` (default 2, set 0 to restore the old "switch immediately" behavior).
- **Failover no longer switches into backups that cannot serve the model**: when a rate-limit / quota switch fires but none of the remaining backup services list the current model in their catalog, the gateway keeps the original 429 (with its `Retry-After`) instead of replaying into a guaranteed "Unsupported model" — most clients back off and retry on 429, so the task heals itself. Explicit "provider:model" mappings are unaffected, and skipped candidates are still logged with a model-mismatch note.
- **Config package imports now preview before applying**: all three import paths — nearby computers, pasted links, and package files — first show which services will be imported and each service's relation to your local setup (new / overwrites same-id / same source exists); tick the services you want, then apply. Overwrite rows expand into a field-by-field comparison against your local config (endpoint, key, model catalog) so you can see exactly what changes. Nearby pulls previously imported immediately on approval; they now go through the same preview.
- **Package imports default to additive, not wholesale replace**: applying adds the selected services to your current setup — local services, profiles, presets and schedule rules all stay untouched (same-id services are overwritten only when explicitly ticked). For machine migration, switch to "Replace all (migration)"; a snapshot is still taken before applying, and client attach settings are never touched.
- **Preview step for importing existing configs**: in "Add service → Import from local apps", after picking candidates you now see a preview of the services that will be created (base URL, protocol, key presence, model list) and their matching routes, and the import only happens after you confirm. Candidates previously muted via "don't remind me" are now marked "(dismissed)" and can still be picked.
- **Empty import results now explain themselves**: when every candidate is unimportable, the dialog used to show only "No importable legacy configs found" with no reasons; it now lists the skipped entries with causes (already in ModelDock, points to a local proxy, no key, config parse failure, and so on).
- **Nearby computers are now tellable apart**: each computer card shows a "port · version · this computer" line — multiple ModelDock instances on one machine (production + a dev sandbox) no longer render as two identical names, and local instances are flagged "this computer".
- **Windows Firewall auto-allow**: installs and updates now check and add the inbound allow rule automatically (same-subnet only; existing rules are left alone). When the firewall has not allowed ModelDock, the "Phone Remote" card shows a warning with an **"Allow now"** button — one click, one system confirmation; `modeldock doctor` gains a matching check.
- **Probe monthly budget default raised to 2M tokens, now editable in the console**: the old default of 50k was tight for active usage — normal use could hard-stop all active probes within a month. The new default is roughly 10× observed manual monthly spend: effectively unlimited day to day while still capping runaway loops. The monthly-budget line in the "Probe self-usage" dialog gains an **Edit** button; changes take effect immediately, no restart needed (previously config.toml had to be edited by hand).

### Fixed

- **The context-verification confirm number is real again, and confirming no longer bypasses the guards**: the "context window verification" estimate previously showed the nominal tier value (10k tokens) while a 1M-declared model actually pads ≈900k — the confirm figure was off by two orders of magnitude; worse, confirming also bypassed the padding clamp and the evolution master switch. The estimate is now the real pad target (confirm ticket, dialog and CLI from one source), and manual approval only clears the "pending confirmation" gate — clamp and master switch always apply. CLI explicit runs of this probe are no longer silently skipped in default confirm mode (confirming releases it), and the skip reason gained a human-readable hint.
- **Expired "pending spend" tickets clean themselves up**: expired confirmation tickets used to stay on the panel forever with an approve button that always failed; the panel now sweeps them on open, with a daily background fallback.
- **The probe monthly budget no longer accepts silently-ignored decimals**: entering 0.5 or similar used to floor to 0 on disk and then read back as the default — "shrink my budget" silently became "no limit"; integers ≥ 1 are required now, enforced identically in the dialog and on the server. Saving the same value also no longer pays a full config hot reload.
- **The sync wizard no longer cross-contaminates when switching target type**: an in-flight WebDAV pre-check (a network request, up to 15s) used to be re-stamped as a local-directory card when you switched back, landing the join on the wrong target; switching now invalidates the in-flight check. A plain-http WebDAV URL now shows a warning on the pre-check card that the app password travels unencrypted.
- **Firewall checks no longer misfire on Windows paths with apostrophes (e.g. O'Brien)**: the allow-rule query and elevation command did not escape PowerShell strings, so apostrophe paths always read as "not allowed" and could truncate the command.
- **Docs aligned with behavior**: the evolution master switch is documented as three-state (confirm mode by default; the docs used to say "off by default", contradicting the code); the "Metadata evolution" panel mention now reflects the hidden console entry; `evolve prune` is described as pruning aged *pending* proposals.
- **Sync panel buttons match the panel's type scale**: the "Reconfigure… / Detach… / View sync status / Cancel / Detach" buttons across the status panel, detach confirmation and success views used the large button tier (modal primary tier); they now all use the small tier, consistent with the wizard's submit button and the panel convention everywhere else.
- **Sync done / detach-success views match the panel's type scale**: the "✓ Joined / detached" success headings used the large display size (modal-title class) and the hint lines ran large — headings now fall back to the panel's small text (emphasis via the check mark and semantic color), and hint lines like "keep the passphrase safe" match the small-size convention of the other panels.
- **The "Reconfigure…" button on the detach-success view is right-aligned**: the button on the post-detach confirmation page was still left-aligned (one more button row that slipped through); four scattered inline right-alignment workarounds across the sync wizard and done pages are also consolidated into a single button-row component, so button-row alignment now has one definition site.
- **Multi-machine sync is now configurable from the console**: a "Sync" switch joins the services toolbar next to "Mobile console" — one click to pause/resume, and the caret opens the sync panel (target, revision, members, conflict/error at a glance) with the built-in setup wizard: after entering the drive folder it auto-pre-checks and tells you clearly whether you will "join an existing lineage" or "create rev 1"; a wrong path or an unfinished drive sync raises an amber warning that blocks accidental islands (the silent-island trap of the CLI era). The panel also offers "Detach": local-only exit (auto-backed up; the drive lineage and other machines are unaffected). Zero CLI required.
- **Multi-machine sync now supports WebDAV drives**: the setup wizard gains a "WebDAV" target type — enter the URL, subfolder, username and app password to join an existing lineage on Jianguoyun / Nextcloud / Synology and the like (auto pre-check once all four fields are filled; credentials are used only for the connection check and key derivation, never logged). Panel and detach-confirm buttons are now right-aligned, and the sync panel gets the same framed look as the mobile-console panel.
- **Probe progress is now visible live**: during a multi-round health check the diagnostics button used to just spin; it now shows "sample n/3 · round m/5", so the total of 15 requests is predictable.
- **The health badge is back to always-on**: service-card health badges return to "shown whenever a verdict exists" (healthy green included); blank means probes have never run — the previous release's "only when abnormal" rule is retired, so health state is readable at a glance.
- **Two security hardenings**: static security scan alerts are now at zero — the negative cache for failed model-list pulls no longer uses password-hash-class functions (an in-process trusted domain needs no fingerprinting), and admin route dispatch became a traversal with equality matching; no behavior change.

- **Probe verdict evidence no longer keeps a stale "unverified" flag**: when a multi-sample consensus probe settles into a stable state, the winning evidence could permanently carry the conflict-period "unverified" marker on disk and in views, making a verified conclusion look unverified; consensus buffers now store clean evidence, so the settled verdict matches the actual measurement.
- **The shared direct-connection pool is no longer torn down**: with a service set to "follow environment-variable proxy" while no proxy variable is set, a console switch or config hot reload closed the pool shared by all direct services — every direct request then failed with "client is destroyed" until the gateway was restarted. The shared pool now survives config reloads, and proxy caches are keyed by the resolved proxy address (env changes take effect instead of freezing the first result).

- **cc-switch official login rows no longer falsely report "TOML parse error"**: the OpenAI official login row carries no custom config (empty config) and was previously treated as a corrupted config, producing an unusable diagnostic entry; it is now skipped silently.
- **cc-switch database read failures now report the real cause**: when the built-in SQLite fails to read the database (locked or corrupted file), the error used to be swallowed while falling back to the external sqlite3 command, so the reported message came from the command layer and masked the real cause; the true error is now surfaced directly.
- **Streaming models' probe spend is no longer under-counted**: streaming probes previously received no usage report, so spend was recorded as empty — budget consumption and the "probe self-usage" meter both ran below reality; spend is now recorded faithfully and the budget gate and meter read true again.
- **The console overview no longer snaps back to stale state**: when a config change (e.g. toggling autostart) landed while a refresh was in flight, the in-flight old result overwrote the page; refreshes now carry a generation guard and stale results are always dropped.
- **Three interaction fixes in merge-import review**: confirming no longer double-submits (options and buttons lock while a run is in flight); the review page's progress indicator no longer overflows when long; selecting more than 16 packages at once now errors explicitly instead of silently truncating.

## [1.8.3] - 2026-11-27

Multi-machine sync and probe polish: lazy-loaded health history and clearer sync status; a CLI sync status fix plus a batch of stability fixes from the health audit and orchestration race hardening.

### Improved

- **Health history loads on demand**: opening a service's health modal fetches only the latest 10 verdicts for that service — instant open; expanding loads the full window, newest entries always first.
- **Slimmer top status banner**: "Local gateway running · port 8687" is now a green dot plus the port number — an open page proves it is running, and the port is the only per-instance identifier on the page; the full explanation moved into the hover tooltip.
- **Slimmer, greener sync badge**: the top-bar "Device sync · on" gray pill is now a green "Sync" pill — green means on; conflict / error / paused still change both color and text (amber "Sync conflict", red "Sync error", gray "Sync paused").
- **Release artifacts now prove their build origin**: every published artifact on GitHub Releases (per-platform archives, `ModelDock.dmg`, the Windows installer) now ships with an artifact attestation — verify with `gh attestation verify <file> -R ObsidianTrine/model_dock` that it was built by this repository's CI and was not swapped in transit.

### Fixed

- **CLI sync status no longer always says "waiting for the gateway"**: `modeldock sync status` used to decide whether the sync engine was running inside the CLI process, while the engine actually lives in the gateway process — it showed "waiting" even with the gateway up. It now asks the running gateway for the authoritative state and only shows "waiting" when the gateway is truly down.
- **Replacing a key no longer keeps a stale "dead" verdict on the badge**: after replacing a service's key, the previous "auth-dead" probe verdict kept the dead badge lit; the stale verdict is now cleared and the badge reflects reality.
- **Probes no longer fake-timeout at 15 seconds**: multi-round serial diagnostics were capped by the frontend's default 15-second request timeout and always got cut off; now relaxed to 120 seconds, and the timeout note says the engine keeps running in the background.
- **A successful direct hit no longer leaves a "model mismatch" trace**: static pre-filtering in the failover chain used to record a trace even when the primary choice succeeded directly, flagging successful requests as warnings in the error list; traces now ride along only on a real deviation or a final failure.
- **A starting gateway is no longer misjudged as not running**: while another process was starting and its state file was not written yet, `stop` / `status` had a check-then-write race; now closed with the instance lock.
- **Concurrent sync-engine remounts are serialized**: two remounts racing in the "detach → wait for in-flight tick" window could leave an orphan loop double-writing to the same sync target; remounts are now chained and re-read the on-disk state after waiting.
- **Orchestration approvals and self-heal no longer step on each other**: manual approvals, auto-approvals and orphan self-heal share the task lock end to end; manually claimed task cards are no longer taken over by auto-resume; the watchdog circuit-breaker's stop flag is set earlier so trailing actions cannot slip into the breaker window.
- **A failed key save no longer looks successful**: if encryption or the disk write failed (full disk, file locked), memory already held the new value while the disk kept the old one — the gateway would keep using a key that was never persisted until a restart silently reverted it. It now rolls back to the on-disk state and reports the failure.
- **A crashed writer's lock is taken over instead of surfacing as a timeout**: a leftover config write lock had to expire before anyone could proceed, while waiters timed out sooner and got "timed out — delete the .lock file and retry" even though recovery was automatic. Stale locks left by a crashed writer are now taken over; only a genuinely hung holder reports a timeout.
- **Compressed upstream error bodies can no longer exhaust memory**: decompression had no output cap, so a few hundred KB of highly compressible error body could balloon until the gateway's event loop stalled. Output is now capped at 2MB; beyond that the raw bytes are used (the readable error head is preserved).
- **Switching from the console or phone no longer overwrites command-line edits**: the "auto failover" state carried into a switch came from an in-memory snapshot, which goes stale when the file watcher degrades — a later switch could silently revert what the CLI had just changed. Fields not explicitly supplied now always follow the latest on-disk config.
- **An unresponsive gateway is no longer reported as "not running"**: when the health check timed out (slow machine, slow key decryption), `status` / `stop` / `rotate-token` concluded the gateway was down — worst of all, `rotate-token` rewrote the state file and left the running gateway with a token that no longer matched the console. Three states are now distinguished (running / unresponsive / stopped): unresponsive is reported as such, the state file is left alone, and blind token rewrites are refused.

## [1.8.2] - 2026-11-25

Usage visibility and probe experience upgrades: unified usage modal, unified diagnostics modal, selectable probe model; one-click update now resumes in-flight downloads.

### Added

- **Unified usage modal**: the top bar and service card usage badges now show "Today X.XM · $X.XX" (tokens consumed through the gateway today plus estimated cost at list prices). Click to open the usage modal with today / 7-day / 30-day windows; the all-services view lists tokens / spend / request count per service — click a service row to drill down into its per-model details, and the service card badge goes straight to that service. Costs are estimated from public list prices; models without a matched price count as $0 and are listed at the bottom of the modal as a reminder.
- **Unified diagnostics modal**: the "Latency" button on each service card is now a diagnostics entry — click to see the full probe verdict. Error details are fully readable and a click on the line copies them; the health badge only appears when something is wrong, keeping healthy services clean.
- **Selectable probe model**: each service can specify which model health checks run against (dropdown in the "Edit Service" modal; defaults to the service's default model) — no need to swap the default just to diagnose one model.
- **One-click update resumes in-flight downloads**: clicking "Update now" while an update package is still being prefetched in the background picks up the existing progress and installs as soon as the prefetch completes, instead of downloading from scratch.

### Improved

- **Slimmer probe spend badge**: the "probe spend" badge no longer shows when spend is zero, with shorter text; full budget details moved to the tooltip and the detail modal.
- **Collision-safe task finishing**: when finishing a task while the autonomous orchestrator is running a test suite, it now waits for a quiet window and retries, instead of having tests wiped out by concurrent cleanup.

### Fixed

- **Smoother integration for thinking models**: when an upstream rejects the thinking parameter, it is now stripped automatically and the request resent once — adapting to provider differences instead of failing.
- **More accurate probe verdicts**: conversational models are no longer mislabeled as "degraded" (the echo check now tolerates reasoning blocks and code fences); Anthropic-line health checks default to deep thinking off, so reasoning tokens no longer eat into the echo budget and produce empty verdicts.
- **Modal close button no longer loses its icon**: the ✕ close button on some modals (probe details / merge import / usage) previously rendered as an empty shell.

## [1.8.1] - 2026-11-23

### Added

- **Single-model query endpoint**: `GET /v1/models/{model-id}` returns that model's catalog entry (same shape as a model-list entry), with `?provider=service-id` to query a specific service's catalog. This path was previously relayed to the upstream, returning the upstream's own catalog — inconsistent with the model list's locally curated catalog. It is now answered locally: unknown IDs get a 404 with an actionable hint, and no upstream call is made.
- **Service health checks (probe suite)**: the console service list gains health badges (healthy / auth-dead / quota / rate-limited / unreachable), and every verdict can be expanded to its evidence (probe time, status code, sanitized error excerpt). `modeldock provider test <provider-id>` manually checks a single service with hands-on probes — auth echo, streaming, vision, tool calls, structured output, reasoning, context retention, system-prompt adherence, caching, output cap, performance profile — exposing relays that "accept images but never look", drop history, or serve a different model. Checks only mark; deletion is always your call.
- **Fully controlled check costs**: before any real request is sent, the estimated token cost is shown and confirmed step by step — zero requests until you confirm; a monthly budget caps probe spend at 50,000 tokens by default (`[probe] budget_tokens`), tracked in a separate probe ledger that never mixes into the traffic usage dashboard; scheduled checks run only the zero-token passive signal (live-traffic error aggregation) by default, and enabling token-consuming scheduled checks requires explicit authorization (`[probe] cost_ack`).
- **Per-key pool audit**: multi-key pools can be checked key by key (see exactly which key is dead and which is alive) without disturbing the pool's cooldown or rotation state.
- **Measured-capability hints**: in the edit dialog's model table, the vision checkbox tooltip now says whether the capability was probe-measured — measured entries show the probe time, unmeasured ones suggest running a probe (your explicit config always wins).
- **Service health history at your fingertips**: click the health badge on a service card to see that service's 30-day verdict timeline (when it flipped to quota, when it died — filterable by model); the usage banner gains "probe self-usage" — this month's check spend and remaining budget at a glance, with a loud warning when the budget is exhausted.
- **Multi-package merge import**: `modeldock config merge <files...>`, or select several files at once under the console's "Config package → Import → Package file" to merge them (per-package passphrases, which may differ) — multiple `.msync` packages deduplicate into one list (same base URL + same key collapses into one service), marks each service as keep candidate / review / dead based on probe verdicts, and writes only what you select in one pass; the preview writes nothing to disk, and a config snapshot is taken before applying. Note: applying is whole-state replacement — local services you did not select and that are absent from the packages will be removed (stated in the confirmation prompt).

### Improved

- **Circuit breaker for uncommitted idling**: when an agent keeps working for a long time without committing, it used to be logged but never stopped; it now goes through the same circuit-breaker path as the watchdog — stopped and handed to a human instead of burning budget.
- **Lifetime cap on auto-resume**: a task card can now be auto-resumed at most 3 times (configurable) across its whole life; beyond that it goes to a human — crash-resume loops no longer restart and spend forever.
- **Fixup cards can see the root cause**: fixup prompts used to carry only the last 200 lines of logs, so the root cause was often truncated away; they now include the gate summary, the first error, and the previous round's result (each truncated gracefully when overlong).
- **Sync degradation is no longer silent**: when the local file watcher fails (directory removed, system handle exhaustion, …), sync falls back to polling and data convergence is unaffected; previously this fallback was completely silent — the only symptom was "changes get pushed mysteriously slower", with no clue to investigate. The console now states the reason explicitly, and with debug logging enabled (`gateway start --debug`) the event is also recorded to `logs/debug-<date>.jsonl` for post-hoc tracing.

### Fixed

- **Multi-key services no longer pick stale keys on direct attach**: after adding a key pool to a service, switching a client to direct attach could previously write an out-of-pool stale key (that can't connect) or falsely report "Key unreadable"; key lookup now follows the same pool-first rule as the relay hot path, and when everything fails the error says the pool keys are all unavailable.
- **Console reset no longer fakes success**: reset deletes the config and secret files; when they couldn't be deleted (e.g. locked by another process — common on Windows), the console used to report success while the config stayed alive; it now fails loudly with an actionable hint.
- **Concurrent writes no longer lose API keys**: simultaneous writes (e.g. console and CLI saving at once) could previously overwrite each other and silently drop a key, leaving the service failing with mysterious 503s; key slots are now allocated under the write lock and a failed write rolls back — no more configs pointing at an empty key slot.
- **The watchdog no longer stands down early on long tasks**: the watchdog's check count used to be a fixed number, leaving the tail of large-budget tasks unwatched; it now scales with the task's budget and stays on guard throughout.

## [1.8.0] - 2026-11-15

Update restore ships: every update keeps the previous version, one-click zero-download rollback; a security-hardening batch and a set of robustness fixes.

### Added

- **Update restore, one-click rollback to the previous version**: every successful update now keeps the full previous install around (the Windows setup flavor previously kept nothing); when something goes wrong, the tray's "Restore update" menu item or `modeldock update --restore` swaps the old and current versions back in place — zero downloads, done in seconds, and clicking it again swaps forward for free. Restore does not depend on the gateway (which is exactly when you need it most).

### Improved

- **A batch of security hardening**: static security scan (CodeQL) findings cleared to zero — low-risk regex backtracking surfaces (Bearer extraction now parses token-by-token), admin-plane cache keys switched to HMAC, log format strings parameterized, explicit quote rejection in autostart scripts, credential masking in troubleshooting scripts, and more. No behavior change.

- **Log page fixed-width columns no longer truncate silently**: three spots on the log page now render in full — English column headers, 8-digit millisecond values, and long underscore-prefixed profile names; the audit target cell gains full-text hover.

### Fixed

- **Four Codex attach defects closed**: detaching from a half-attached state no longer leaves dead references (previously every `codex -p` route went dark); direct-mode attach no longer rewrites other routes' profiles; your own profiles are no longer overwritten and hijacked; after switching a route to a service without a model catalog, the stale catalog pointer is no longer left behind (selecting it used to fail with 400).
- **Model failover counters no longer inflate**: upstream 429 backoff retries are no longer double-counted, and a rewrite that failed to land no longer counts as "absorbed" — the `model_fallback` metrics now match what actually happened.
- **Hand-edited failover maps are guarded**: a config.toml entry mapping a primary model to itself no longer bypasses meltdown fast-fail, and the tail of the backup chain no longer synthesizes a same-model candidate that retries in vain.
- **Honest errors when the whole failover chain is filtered out**: when every automatic candidate is dropped by model-catalog filtering, the gateway used to answer a misleading 502 "connection failed (undefined)"; it now returns 503 and logs a "model mismatch" entry in the request log.
- **Type guards on admin API parameters**: booleans used to be silently treated as 1 — incidents like a 1-minute TTL, a 1-token daily cap, a schedule landing on Monday, or a context window of 1 are gone; non-number parameters are rejected with 400. **Behavior change**: string numbers (e.g. `"60"`) that used to pass are rejected too — send actual numbers.
- **Accurate latency for one-shot credentials**: a request that succeeded only after 429 backoff retries records just the final attempt's duration — retry waits no longer pile up into inflated latencies, and same-priority tie-breaking on the backup chain is no longer misled by them.
- **"Add service" catalog refreshes immediately after sync import**: after a sync / import brings in new presets, the preset catalog in the console's "Add service" dialog used to keep showing the stale list until the gateway restarted; it now refreshes right away.
- **`gateway start --port` validates before starting**: non-numeric or out-of-range ports no longer crash with a raw internal error — you get an actionable error message with an example instead.
- **Sync packaging refuses symlinked roots**: when the sync whitelist root is itself a symlink pointing elsewhere (e.g. `~/skills` linked to the data directory), secret files could previously bypass the exclusion rules and slip into the sync package; such roots are now refused.
- **Import scan isolates per-client failures**: a single client's broken config file (e.g. saved as UTF-16) no longer fails the entire import scan — the remaining clients are inventoried as usual.
- **Hand-edited config.toml structural errors are caught on load**: writing a single value where a table belongs used to crash with a raw error at the point of use; it is now rejected when the config is read, with an actionable message.

## [1.7.3] - 2026-11-12

Model-level failover ships with long-run observability increments; Codex attach polish; automatic failover now checks model catalogs, among other fixes.

### Added

- **Model-level failover**: when the primary model inside one provider runs out of quota, the gateway retries on a backup model of the same provider instead of surfacing the quota error to the client. Only quota-exhaustion errors trigger it (HTTP 402, or a 429 with a quota-flavored body) and only after the provider's backup chain is exhausted; the backup model's unit prices must stay within ±5% of the primary's on both input and output (enforced by the CLI/console write paths); **unmapped models never trigger**, so quality-sensitive roles such as reviewers and planners are never silently swapped. Configure with `modeldock model fallback <service-id> <primary> <backup>` or the "Model failover" block in the console edit dialog; `model_fallback = { "primary" = "backup" }` in the service section of config.toml is equivalent, and changes hot-apply immediately.
- **Circuit-breaker visibility down to the model**: the observability metrics gain a model-level meltdown list (`model_meltdown`) — previously only provider-level meltdowns were visible; now you can see at a glance which model inside a provider is melting down and how long until it recovers, instead of misreading a single-model meltdown as a site-wide outage.
- **Model failover is observable**: the metrics endpoint (`GET /_modeldock/metrics`) gains a `model_fallback` section — per "service × model", the cumulative failover count (`fallback_count`) and how many of those were rewritten in-gateway without reaching the original model's upstream (`absorbed_count`); whether failover happened, and how often, is visible at a glance instead of being inferred indirectly from the model usage distribution.
- **Usage stats by the hour**: the usage endpoint (`GET /_modeldock/usage`) gains a `bucket=hour` hourly bucket — troubleshooting no longer means staring at a whole-day total; tokens burned and cost per hour are listed hour by hour.
- **Per-model latency metrics**: the usage endpoint (`GET /_modeldock/usage`) summary adds response latency broken down by model (`latency_by_model`) — see how fast each model within a provider responds, so model selection rests on data.
- **Upstream rate-limit headroom is visible**: forwarding logs gain an optional `ratelimit` field — when the upstream response carries rate-limit headers (`x-ratelimit-*` / `retry-after`), the remaining quota and reset time are recorded and passed through as-is by the log query (`/logs/query`); if the upstream sends none, nothing is recorded and nothing is guessed. Troubleshooting shows how much headroom the upstream reported and when it resets.
- **Usage ledger for one-shot credentials**: usage and cost of per-task one-shot credentials (ephemeral harnesses) now get their own ledger — reconcile per credential, so each orchestrated task's spend no longer disappears into the provider total.
- **Renewable one-shot credentials**: the admin plane gains a renewal endpoint, `POST /_modeldock/harness/renew` — long-running tasks can top up a one-shot credential before it expires instead of hitting a mid-task 401 and starting over. Renewal only extends (a request below the remaining lifetime leaves the expiry unchanged), capped at 24 hours like issuance; expired credentials are refused (410) — provision a new one instead; the token is never re-issued or echoed.
- **Ready-to-copy price override sample**: the repo now ships `docs/examples/pricing.json` (list prices for common Zhipu GLM models, with deployment notes) — when discounted / plan prices differ from the bundled list prices, copy the sample to `~/.modeldock/pricing.json` and cost estimates follow your actual unit prices (agent sessions are blocked from writing the real data directory; place it manually as the user).
- **Codex attach polish**: under gateway mode, Codex's `/model` picker now lists and accepts models from the gateway's catalog; switching the cloud service re-bakes the attach config automatically (previously Codex stayed dark until manually re-attached); `codex -p` switches routes by profile in one step; direct mode gains a guard against accidental takeover.

### Improved

- **Managed Node runtime updated to 24.22.3**: follows the upstream 24-line security patch; installed / self-hosted runtimes pick it up with the new version.
- **Billable accounting and per-model usage in the usage aggregate**: `GET /_modeldock/usage` gains billable token counts (excluding non-billed cache reads) and per-model bucketed usage (`tokens_by_model`) — reconciliation and cost figures stop mixing in cache reads, and each model's usage buckets are visible separately.
- **Routine dependency bump**: dependency overrides pin minimatch ^11.0.1, zeroing `npm audit` findings (build + full test suite verified; no behavior change).
- **Cheaper idle polling**: the background update check moved token parsing inside its throttle / backoff guards — idle polling no longer touches the system keyring.

### Fixed

- **Automatic failover no longer replays incompatible models**: when the primary service fails over, automatic candidates missing the requested model in their own model catalog are skipped instead of replayed — each replay was a guaranteed-to-fail upstream round trip; explicitly configured candidates are unaffected.
- **Request log table horizontal overflow**: overlong error cells stretched the whole table into sideways scrolling — fixed layout with flexible columns and line-clamped cells now; full text on hover.
- **bigmodel preset adds glm-4.5-air**: the scouting-tier model joins the catalog with conservative capability metadata, selectable out of the box.

## [1.7.2] - 2026-11-08

Update prefetch with one-click second-level installs, readable request logs, and protocol checks before pinning; the bigmodel preset ships with the Anthropic endpoint; the tray "Check for Updates" now checks live.

### Added

- **Update prefetch — one-click upgrades finish in seconds**: once a new version is found, the matching package for this machine is downloaded and verified in the background (enabled by default; set `config.toml [update] prefetch = false` to opt out). The update button in the web console and tray becomes "Install Now" — clicking it skips the download and goes straight to the swap, done in seconds. Downloads resume from where they left off after a network interruption. Checksums are always re-verified against the official source before installing; a corrupted cache is discarded and re-downloaded automatically. Security semantics unchanged.

- **Request logs you can actually read and search**: every candidate on the automatic failover chain is now recorded with the request log — which service was skipped and why (missing protocol endpoint / unusable keys / concurrency queue timeout), and where the request finally landed, instead of a bare service ID. The console "Request log" panel adds filter tabs (Errors / Operations / All / Successful, defaulting to Errors): error rows show the failover chain summary and a fix hint directly (the raw upstream error moves into the hover tooltip); every row (console operations included) gets a copy button, and a "Copy page" button in the pager copies the whole current view at once; recent successful requests (last 200) are visible under "Successful". Log files gain structured fields (level info/warn/error, cause code, fix hint); historical logs are unaffected.
- **Top bar links to the project homepage**: the logo and product name in the console top bar are now clickable and open the GitHub project page in a new window.

### Improved

- **Tray "Check for Updates" now checks live**: clicking "Check for Updates…" in the tray could previously return a cached result up to 24 hours old (missing releases published minutes ago); it now always queries GitHub in real time. Automatic checks keep their throttling. The web console is unchanged (manual check entry points are the tray menu and `modeldock update --check`).

### Fixed

- **The built-in "Zhipu GLM · bigmodel" preset now ships with the Anthropic-compatible endpoint**: services added from this preset come with the Anthropic protocol URL (`https://open.bigmodel.cn/api/anthropic`, verified against Zhipu's official docs), so Anthropic-protocol clients such as Claude Code can attach or pin directly without manually adding the endpoint under "Edit Service". The preset previously had only the OpenAI-compatible URL (the Anthropic preset was removed in 2026-10 based on a mistaken "endpoint offline" conclusion). Already-added services are unaffected — existing bigmodel services still need the endpoint added once via "Edit Service" (or delete and re-add).
- **Protocol compatibility is now checked before pinning a route — no more "pinned successfully but never reachable"**: the gateway does not translate between protocols, so pinning an Anthropic-only client (Claude Code) to a service that only has an OpenAI endpoint made every request silently fail over to other services while the pinned service never received any traffic (typically surfacing as "model does not exist or you lack access"). Pinning in the console, `modeldock harness route` on the CLI, and attach-to-a-specific-service now verify the client's protocol against the service's endpoints before writing, and reject mismatches with two fix paths (add the missing protocol endpoint to the service, or pin to another service that supports it). Protocol-adaptive clients (ZCode, dsh) are unaffected.

## [1.7.1] - 2026-11-07

A round of polish and fixes: gateway debug logging mode, a "Clear models" button in the edit dialogs, sharper vision-capability detection; plus a fix for the tray-launched gateway exiting silently.

### Added

- **Debug logging mode**: off by default, enabled for troubleshooting via the `gateway start --debug` flag, the `MODELRDOCK_DEBUG=1` env var, or `config.toml [gateway] debug = true` (hot-applied on config save, so tray/autostart-launched background gateways can turn it on too). When on, `logs/debug-<date>.jsonl` records per-request access details for the admin API (method/path/status/duration) and child-process invocations (version probes, key encryption, etc.) with outcome and timing; admin 4xx/5xx responses are always logged to the event log regardless of the switch. `modeldock doctor` shows the current switch state and the latest log file. Debug logs never contain key material.
- **"Clear models" button**: the model section of the edit / add-service dialogs gains one-click clearing (instead of deleting rows one by one), with a two-step confirmation against stray clicks — the first click flips the button to "click again to confirm", and it reverts automatically after 3 seconds.

### Improved

- **Sharper vision-capability detection**: vision capability now prefers the upstream's own declaration (when the upstream explicitly says supported or not, that wins over the built-in table); out-of-table DeepSeek variants (tier / date suffixes) are recognized by prefix fallback; o1-mini / o3-mini are no longer mis-flagged as vision-capable (confirmed text-only per OpenAI's official docs).

### Fixed

- **Fixed the Windows background gateway silently exiting on "Attach Claude Code"**: the version probe's child-process invocation made Node write a deprecation warning to stderr; when the tray-launched gateway had broken stdio handles, that write killed the process without any trace (crash log included — the console just showed "cannot reach the local gateway" and the gateway was gone). Now hardened on four layers: the probe uses an equivalent invocation that no longer emits that warning; the crash log is written before any console output (a broken stderr no longer swallows the crash file); the daemon downgrades stdio write errors to non-fatal at boot; and the tray explicitly redirects the gateway child's stdio. Foreground `modeldock gateway start` was never affected.
- **DeepSeek V4.1-Flash vision flag added**: the bare ids (`deepseek-v4-1-flash` / `deepseek-v4.1-flash` and date-suffixed variants) carried no vision flag, so the attach input modality and the console pre-check were missing; the pro line stays text-only.
- **Model edit dialog, three polish fixes**: unticking "vision" now sticks on save instead of being backfilled by the built-in table (recorded explicitly as "none"); the "Clear / Fetch" buttons sit grouped right-aligned; the fetch-models panel no longer leaks scrolling rows through a gap while stuck to the top.

## [1.7.0] - 2026-11-07

Gateway supply capabilities ship: multiple API keys per service, per-service concurrency caps with queuing, upstream health observation, and one-shot client credentials; deep doctor checks with post-fix re-verification; faster config saves and a lighter console; a batch of reliability fixes.

### Added

- **Multiple API keys per service**: append extra keys to one service (CLI `provider set-key --add` or the console); the gateway rotates them to spread load, and when a key is rejected by the upstream (401/403) it cools down and the next key retries — one dead key no longer breaks the whole route.
- **Per-service concurrency cap with queuing**: each service can set a max concurrency; excess requests queue (wait limit configurable) instead of hammering the upstream. When the upstream rate-limits (429) with a retry-after hint, the gateway waits once and retries; when every service on a route is saturated, the error names the service and suggests tuning.
- **Deep doctor check (`--deep`)**: sends real requests for the active service to verify auth and the end-to-end path — problems that used to pass a checkup while the client still failed, such as "endpoint reachable but the key is rejected" or a mistyped model name, are now caught directly; when the gateway is running, the full gateway path is verified.
- **Second-granularity sail duration**: `sail --duration` accepts `90s` and `1m30s` forms — smoke tests and scheduled short sails no longer need to round up to a whole minute; `schedule --mode sail` allows the same. Existing `45` / `90m` / `2h` / `1h30m` behavior unchanged.
- **Upstream health observation**: the gateway tracks per-service error-rate sliding windows (last 5 minutes / 1 hour, bucketed by rate-limit / 5xx / connect failure / quota rejection) and aggregates them into a health state; new per-client usage endpoint, upstream model availability endpoint with periodic probing — data for manual troubleshooting and automated orchestration alike.
- **One-shot client credentials**: admin endpoints to mint and revoke ephemeral client credentials for automated tasks (time-limited, usage-capped; the token appears in plain text only once in the minting response) — expired ones are reaped automatically, and revoking never touches persistent config.

### Improved

- **Billable token accounting**: usage stats gain a billable token count (excluding non-billed cache reads); cost conversion, task budget circuit-breaking, and reconcile discrepancy rates now use the billable figures — heavy cache users' ledgers no longer overstate.

- **doctor re-checks after fixing**: `modeldock doctor --fix` now re-runs the health check immediately after applying fixes, marking each item resolved / still present / new — no need to re-run manually; a totals line ends every checkup, and the exit code is 1 when issues exist so scripts and CI can branch on it.
- **doctor finds more and fixes more**: a new gateway version-drift check (upgraded but not restarted, so the gateway still runs stale code — restart with one step); the port occupier is shown by pid and process name when the configured port is taken; oversized logs can be pruned to the retention window in one step; a broken autostart entry can be reinstalled in one step; port drift and a broken hot-reload watcher can be fixed by restarting the gateway.
- **Sectioned release-note summaries**: `update --check`, native tray dialogs, and the console summary now report per-section item counts with highlights (Added / Improved / Fixed) — every kind of change gets exposure on big releases instead of only the first few entries.
- **Saving configuration changes is noticeably faster**: a save no longer hot-reloads the gateway state twice and no longer invalidates the API-key cache — previously every save (even a name-only edit) triggered a double reload and threw away all cached keys, forcing the next read back to the system keyring (tens of milliseconds each on macOS); editing a service also no longer reads the old key needlessly. On Windows, saving an API key drops from "decrypt + encrypt, one PowerShell start each" to usually just the encryption.
- **Client resync after service switch / default-model change is faster**: attach plans for "model-baking" clients (Claude Code, dsh, ZCode, Codex, …) are now generated in one concurrent pass before writing serially — the more clients, the bigger the win; a shared config file is still written only once. Bulk key writes (import, multi-machine sync pull) also write to the system keyring concurrently now.
- **The console overview is lighter and refreshes faster**: the overview poll no longer re-carries the preset catalog and the built-in model table every 5 seconds (~30KB in total; both moved to an on-demand endpoint fetched when the "Add service" dialog opens). Refreshing the overview after saving no longer blocks on a synchronous rebuild — on Windows this could stall for seconds; stale data is now served instantly while a background rebuild converges in milliseconds.
- **`doctor` checks run faster**: previously independent checks (key store, cross-machine ciphertext, gateway liveness, client attach probes, agent config security scan) now run in parallel, so total time approaches the slowest single check — an unreachable upstream no longer stalls everything else for 3 seconds; the biggest wins are on cold Windows starts.
- **Lighter CLI startup**: commands no longer load the bundled models.dev catalog snapshot (1.18MB) — a fixed saving on every command for npm and dev installs; the request hot path also stops re-statting the pricing file on every request (smoother high-frequency small requests on Windows).

### Fixed

- **A batch of client capability-metadata fixes**: ZCode manual model rules hard-coded "no vision" — ticking vision in the console still left the client text-only; it is now written from the service's capability declaration. Codex attach writes the context window / max output limit with the default model (and retracts it on detach); OpenCode now declares the model list so context/vision capabilities are visible client-side; WorkBuddy gains the image-support flag.
- **macOS tray update dialog no longer hard-truncates**: the body now shows the condensed summary instead of the full release notes, with a scrollbar whenever it runs long — buttons can no longer be pushed off screen, and the "content truncated" cut-off is gone.
- **Console key edits now work for multi-key services**: with a key pool configured, editing the key from the console silently wrote the wrong field (forwarding always uses the pool, so the edit did nothing). Also fixed: console reset takes the config write lock before deleting (concurrent writers can no longer "resurrect" deleted config), LAN onboarding failures are no longer swallowed as success, and probe requests stop burning keepalive connections.
- **Concurrent secrets writes no longer drop keys**: when Windows decryption ran slow, a second process could misjudge the lock as stale, barge into the write critical section, and its read-modify-write-back dropped keys — the lock now heartbeats while held; takeover after a dead holder is unchanged.
- **Upstream header timeouts no longer trigger failover**: when a request reached the upstream but response headers timed out, the gateway no longer auto-retries on the next candidate (replays risk double billing) nor counts it toward connect-failure meltdown; only explicitly whitelisted upstream status codes still switch.
- **Windows client configs are no longer rewritten over and over**: existing CRLF files compared byte-for-byte against LF output were misjudged as "changed", rewriting the whole file and snapshotting on every steady-state refresh; equality checks now ignore line-ending differences (written content unaffected).
- **Power-cut-safe persistence**: after an atomic-write rename, the parent directory is fsynced on Unix, closing the window on some filesystems where a "successful" write could vanish entirely after a power cut (Windows behavior unchanged).

- **Fuel ledger drops usage across local midnight**: the sail report fuel section, `reconcile`, and `stats --cost` scan gateway logs split by local calendar day; windows crossing local midnight never reached the end-day log file, silently dropping post-midnight usage or misreporting the whole window as "zero requests". Day iteration now covers every calendar day from start to end (the read side now matches the write-side date convention fixed on 2026-10-02).
- **`schedule install --dry-run` no longer writes any file**: dry-run used to generate the runner wrapper too — the very script an installed schedule (launchd/cron/scheduled task) executes, so a dry-run with different arguments silently changed what the real schedule would run at its next trigger. Dry-run now prints the registration plan and a full wrapper preview, touching nothing on disk.

## [1.6.0] - 2026-11-03

Cost accounting ships: "how much did it cost" is visible end to end, backed by task tiers with data-plane limits, a new round of doctor checks, claude-code onboarding polish, and a batch of fixes.

### Added

- **Per-model cost at the gateway**: token usage in forwarding logs is converted to US dollars at per-model prices — the console status line gains a today-usage badge (requests / tokens / estimated cost, hover for details); the `GET /_modeldock/usage` aggregation gains `cost` and `unpriced_models` fields; `POST /_modeldock/pricing-lookup` serves batch price lookups for the orchestrator (admin-authenticated).
- **Two-level price sources**: bundled official list prices from models.dev (8,000+ models, refreshed with the catalog); when discounted/plan pricing differs, override in `~/.modeldock/pricing.json` (keys = model name or `provider/model`, unit = USD per million tokens). Models without a matched price are counted as $0 and listed as a reminder — prices are never guessed.
- **Voyage fuel ledger**: `reconcile` and `stats --cost` report per-task measured cost alongside the token ledger; the sail report gains a fuel section (total + per-card breakdown), and `sail --max-cost-usd N` sets a fuel cap — measured cost at or above the cap hauls in the sail (stops only; never switches engines). Cost accounting requires `gatewayAdmin: true` in `.dockmaster/workflow.json` (prices via the gateway admin face; enabled in this repo).
- **Task tiers and data-plane limits**: profiles can carry a tier label, and failover only switches within the same tier (traffic of a high-priority service never falls to a lower-tier upstream); per-client limits — a requests-per-minute cap and a daily token-spend cap, with rejections that say exactly which limit was hit.
- **New doctor checks**: log size and free disk space, config.toml parse errors naming the file, and detection of a misconfigured FAKE_HOME test environment.
- **claude-code onboarding polish**: gateway mode disables telemetry and non-essential side-channel requests by default; legacy-client fallback lays out four tiered slots in the service directory (pick by name, not by number); modelPicker is version-gated (below 2.1.243 it automatically falls back to pinning via the `ANTHROPIC_MODEL` env var).

### Improved

- **Actionable errors on high-frequency failure paths**: port exhaustion, 401 with the correct command shape, timeout triage, all-candidates-failed and cloud heartbeat failures each name the next step.
- **Large lists no longer stall the UI**: edit dialogs and the fetch panel render at most 200 rows, with a one-click "show all" at the tail.
- **The fetch panel search box sticks under the header**: it stays visible while scrolling long model lists.

### Fixed

- **claude-code takeover no longer leaves stale model pins**: gateway takeover clears old upstream model-mapping env vars; SMALL_FAST_MODEL migration no longer picks them up either.
- **Console reset matches the CLI semantics**: snapshot first, restore clients one by one, then clear the keyring and data.
- **Secrets migration no longer drops keys**: writes take the lock and re-read to verify, closing the race; keyring/DPAPI subprocesses get a uniform 10-second timeout kill so they can no longer hang.
- **The Windows tray progress window no longer drags the UI down**: window and timers moved to a dedicated thread.
- **A batch of gateway robustness fixes**: shell-execution timeouts kill the whole process tree (grandchildren holding output pipes can no longer hang it); SSE line buffers are capped; error replies uniformly close keep-alive; model-catalog fetching no longer buffers without bound when content-length is missing.
- **A bad key_ref no longer breaks whole surfaces**: one bad entry no longer crashes doctor / provider list / import / the update status poll — it becomes an actionable error.
- **Guardrails for hand-edited external config**: bad values (provider not an object, rules not an array, etc.) become actionable errors; detach skips non-string model values gracefully.
- **Detach fallback**: plan/apply failures downgrade to warnings and still unregister; dsh credential cleanup no longer blocked by an early return; direct-connect status no longer misreports as gateway.
- **Import keeps the details**: cc-switch / crush preserve actionable skip reasons; name-collision avoidance also checks profiles to prevent silent skips.
- **Cross-machine sync preserves the executable bit**: 0755 scripts stay directly runnable after syncing.
- **The console page now ships a Content-Security-Policy**: the same guard string as the gateway, closing the public-surface defense gap.

## [1.5.2] - 2026-11-01

A batch of stability and security fixes: daemon and update-chain reliability, Windows tray interaction, forwarding and config error handling; the console MCP card is also retired per a product decision.

### Changed

- **The console "MCP Servers" card is retired**: MCP runs over stdio, never touches the gateway, changes rarely, and native client-side management is the norm — the read-only MCP inventory card and its endpoint are removed from the console; the `modeldock mcp list` command and the doctor check remain, so inventory capability is unaffected.

### Improved

- **Managed Node runtime updated to 24.22.2**: follows the upstream security patch; installed and self-hosted runtimes pick it up with the new version.
- **Routine dependency upgrades**: undici 8 (major HTTP-client bump, verified by build and the full test suite) and qrcode-generator 2 (phone-pairing QR code); dependency-surface only, no behavior change.
- **Test and agent processes can no longer write through to the real config**: the write guard now covers agent CLI runs directly and distinguishes trusted writers, and the sync engine's write paths are pinned to their own sandbox — write requests targeting the real home from test/agent contexts are always rejected with an actionable error (the definitive fix for the 2026-10-30 production config overwrite incident).

### Fixed

- **`gateway start --daemon` no longer hangs the terminal**: the command returns as soon as the background gateway is ready — previously the parent process's pipe pinned the event loop and the CLI took over half a minute to return (the double-click-launched window also wouldn't close); daemon logs now land in the logs/ directory, startup failures point at the log path, and a bad-argv crash on Windows no longer leaves a 0-byte crash log.
- **One-click update no longer sticks at "updating" forever**: failures that used to wedge the update permanently — log directory cannot be created, log file locked, update process failed to start — now reset the state and allow a retry.
- **The update flow tolerates transient failures and coexisting instances**: occasional no-diagnosis extract subprocess failures are retried automatically; update staging in the shared temp directory is cleaned by age, so a coexisting production and dev instance no longer delete each other's in-flight download/extract directories.
- **Update status polling no longer clobbers concurrently written data**: all writers to gateway.json go through one serial queue — the status poll could previously overwrite just-written device memory and phone credentials wholesale.
- **Empty credentials no longer pass auth after phone remote is turned off**: LAN auth rejects missing/empty tokens outright (an empty string previously passed the comparison against an empty string), and turning remote off now also closes existing keep-alive connections.
- **The Windows tray no longer stutters periodically**: health probing moved to a worker thread — while the gateway was "half-dead" the tray used to freeze up to 2 seconds every 5 seconds.
- **Three Windows tray menu and display fixes**: no more orphaned "default model" menu item after the gateway stops (clicking it showed a fake error); model paths no longer get doubled backslashes or mojibake from double decoding; update checks now read structured output with a watchdog (no more false failures on English systems, no more missed update prompts).
- **The Anthropic-compatible endpoint of multi-protocol providers is truly reachable**: `/v1/messages` (including count_tokens) requests are explicitly routed as Anthropic protocol instead of falling back to the provider's default; Chinese-language 429 quota messages from domestic upstreams are recognized and trigger automatic failover.
- **Two forwarding and model-catalog fixes**: multi-value response headers (like Set-Cookie) are no longer collapsed into one line; the model-catalog view cache now hits correctly and probing works for responses-protocol providers.
- **Bad config gives actionable errors instead of stack traces or silent miswrites**: a missing/invalid `key_ref` no longer throws a TypeError stack in forwarding or the console (one bad entry no longer breaks the whole page); invalid JSONPath expressions are rejected with the position named — no more silently swallowing characters and miswriting, no more bare crashes on scalar children, and the regression that rejected multi-segment dotted paths is fixed.
- **Scheduled-window validation matches what actually runs**: HH:mm config validation and engine evaluation share one source, ending "validation passes but runtime behaves differently" splits.
- **Two provider-management fixes**: deleting a provider clears the config before the key, so an interruption no longer leaves a half-deleted state; model statistics reflect the freshly fetched catalog immediately after adding a service.
- **Failover logs tell the truth**: the failover chain's logs and error messages now match what actually happened (they used to under- or mis-report actual switches).

## [1.5.1] - 2026-10-29

Root-cause fix for the stuck Windows one-click update, plus multi-machine sync atomicity and a lighter console page.

### Improved

- **A lighter console page**: the embedded scripts are properly minified, shrinking the page 27% (314 KB → 229 KB) for faster loads with zero behavior change.

### Fixed

- **One-click update no longer sticks at "cannot close applications"**: the pre-update step that stops the tray used to fail silently — the process list was parsed as empty due to a line-ending defect, so the tray kept its file lock all the way into the install wizard and the install stalled at an "unable to close all applications" prompt (needing a manual retry or quitting the tray by hand); the tray is now stopped with kill-verify-retry, every step is written to the update log, and the wizard force-closes any remaining lockers instead of waiting 30 seconds for a confirmation prompt.
- **The English UI no longer shows leftover Chinese**: a bilingual audit of CLI and gateway messages fixed 8 messages that were hardcoded in Chinese (dsh attach status notes, MiMo desktop leftovers, protocol options when adding a custom service, cloud pairing failure errors, etc.).
- **`modeldock env` shows the right port**: with an instance running on a non-default port, the displayed environment variables still pointed at the default 8687; they now follow the actually running gateway.
- **Multi-machine sync no longer misjudges conflicts**: pull-apply, baseline re-collection, and conflict detection ran outside a single atomic window, so concurrent timing could misjudge conflicts or drop local pending changes; they now share one config-write-lock atomic section.
- **The 413 explanation for oversized requests always arrives**: when a request body exceeded the limit, the gateway used to reset the connection while the client was still uploading — clients could see a connection reset and retry automatically (a large-body retry loop) instead of receiving the 413 and the raise-the-limit hint; the body is now drained before replying, so the explanation always arrives.

## [1.5.0] - 2026-10-28

Gateway observability, Windows autostart and doctor hardening, plus a batch of reliability fixes around disconnected clients, keyrings, and snapshots.

### Added

- **Gateway observability**: crash traces land in the log directory automatically; a new unauthenticated `/v1/health` data-plane self-check (same view as the management health endpoint) and an admin-gated `/_modeldock/metrics` endpoint (per-service latency quantiles, event-loop lag); request logs and response headers carry a request correlation ID for easier cross-log reconciliation.
- **Windows autostart no longer flashes a black window**: autostart registration moved from a VBS script to the registry Run key, launching the gateway silently at login (self-detached hidden start); reinstall / uninstall cleans up symmetrically and migrates the old registration; the doctor autostart check adapts to it.
- **Three new doctor checks**: sandbox autostart leftovers (cleanable with `--fix`), distinguishing keyring read failures from "no key configured" (with an unlock hint), and cross-machine cipher-reference detection naming the affected services (the whole-class false-negative on macOS's unencrypted backend is fixed).
- **New bilingual config.toml reference**: 62 configuration keys generated from source with a freshness test, cross-linked from the usage docs.

### Improved

- **Direct connect and detach no longer stack confirmations**: redundant confirmation dialogs removed for attaching direct connect, switching back to gateway, detaching, and switching the active service — one click each.
- **Pre-migration snapshot before version-migration writes**: when config.toml's on-disk version lags the tool version, it is snapshotted to the backup directory first (a bad write can be undone with `modeldock restore config`); snapshot failure does not block the upgrade.

### Fixed

- **Client disconnect aborts upstream forwarding**: when a client of a long non-streaming inference walks away mid-request, the gateway stops waiting on the upstream instead of burning tokens; aborted requests are logged as 499 instead of posing as 500.
- **Keyring failures no longer break the failover chain**: a locked or transiently failing keyring skips to the next candidate service (previously the whole chain answered 500); a failed keyring deletion no longer lets the old key "revive".
- **claude-* model names for relay services pass through untouched**: when the service catalog really offers claude-* models, a client's explicitly named model is forwarded as-is; services without a managed catalog behave as before.
- **Console doc links restricted to http(s)**: injecting `javascript:` through a custom preset's docs URL is closed off; sync-packet verification now uses constant-time comparison.
- **Concurrent snapshot writers no longer delete each other's work**: a snapshot directory that has started writing but not yet written its manifest is no longer pruned as an orphan (10-minute marker grace; crashed leftovers are still cleaned up as before).
- **Windows force-stops no longer lose the last log lines**: log streams flush automatically after 3 idle seconds, shrinking the worst loss window from "until the next restart" to seconds.
- **The cloud control plane reports errors honestly**: malformed request bodies (null / arrays / scalars) fall back to 4xx instead of leaking internals; a heartbeat hitting a reverse-proxy error page reports it explicitly instead of crashing on a bare exception.

## [1.4.3] - 2026-10-27

Windows tray menu stability fix: the menu no longer repaints itself periodically while open.

### Improved

- **"Start at Login" now uses a native check mark**: the tray menu item shows its on/off state with the same native check mark as the other options (it used to append a ✓ to the text).

### Fixed

- **The Windows tray menu no longer flickers**: the menu used to be rebuilt from scratch every 5 seconds while open, resetting the hover highlight and collapsing any open submenu; the menu structure now stays stable and only changed items are updated.

## [1.4.2] - 2026-10-27

The Windows one-click update now shows the install wizard instead of failing silently.

### Improved

- **The update opens a wizard, just like installing**: the Windows one-click update now opens the same install wizard as a fresh install (the install path is pre-selected to your current one); click through and the upgrade is done. The wizard also writes a full log to `update-setup.log` under the logs directory, so problems leave a trail.

### Fixed

- **A failed update no longer takes everything down**: the update used to be fully silent — if the installer died halfway there was no message at all, and the tray and gateway never came back (the tray simply vanished after clicking update). The wizard is now visible with errors shown in person, and when the install is cancelled or fails, the tray automatically brings the gateway back up on the previous version.

## [1.4.1] - 2026-10-27

The tray menu item takes back the "Lightweight mode" name, aligned with Clash Verge; behavior is unchanged.

### Improved

- **Tray menu item "Tray-only mode" is renamed "Lightweight mode"**: the name now matches Clash Verge — one click collapses all ModelDock windows and leaves only the tray resident, and reopening the console exits that state automatically. Behavior is unchanged, and tray quick actions stay always-on.

## [1.4.0] - 2026-10-27

A new "Tray-only mode" for the tray, concentrated fixes to the Windows update chain, plus a batch of fixes and security hardening from a full-repo review.

### Added

- **Tray-only mode: collapse every window and keep only the tray**: the tray menu gains "Tray-only mode" — one click collapses all ModelDock windows, leaving only the menu-bar / system-tray icon; reopening the console (tray menu, double-clicking the program, or the browser) exits that state automatically. The checkmark follows in real time: unchecked while any window is open, checked once all are closed.

### Improved

- **Tray quick actions are here to stay**: quick tray actions (switch service, change default model, attach / detach clients) used to be gated by the "Lightweight mode" toggle; they now always live in the tray menu, and the toggle's place is taken by "Tray-only mode".
- **Lighter command startup**: the network forwarding stack no longer loads for every command — `doctor`, `gateway stop` and similar commands produce results faster.
- **The cloud console idles in background tabs**: polling pauses while the page is hidden and refreshes once as soon as you come back.

### Fixed

- **Windows installer users no longer see "processes stopped but nothing installed" after one-click update**: the updater used to wipe its download temp directory as soon as it launched the silent installer, often deleting setup.exe before the installer could read it — the gateway and tray both stopped, no install UI appeared, and the tray stayed on the old version; the installer package now survives until the installer has read it, and leftovers are swept on the next update.
- **Portable (zip) users get the tray updated along with the main program**: the update package now ships the tray binary and replaces both at the same version; previously only the main program was replaced, leaving the tray permanently stale.
- **The tray comes back after a portable update**: when the gateway was not running, the update now relaunches the tray (matching the installer path); when the gateway was running it is still pulled after the gateway is ready, to avoid racing on the port.
- **No more double console windows after installing on Windows**: the post-install tray launch chain used to start the tray program twice, each popping its own console window; the re-launched tray no longer pops a second one — open the console by hand anytime.
- **Requests over the size limit now get a clear error**: the gateway used to cut the connection outright, leaving the client with a connection error and an automatic retry loop; it now returns a clear "request too large" error.
- **Update completion checks handle multi-digit versions**: the update verifier compared version numbers as strings (1.10.0 counting as less than 1.9.0), which could fake completion or drop progress across digit-count boundaries; comparison is now numeric per segment.
- **Bulk import no longer silently overwrites same-named entries**: one-api-style bulk imports used to overwrite same-named candidates within a batch, losing services and keys; names are now de-duplicated and everything is kept.
- **Array-topped client configs (e.g. WorkBuddy) no longer bloat on every write**: the indentation of these JSON files doubled on every rewrite with no ceiling; it now stays stable.
- **Cloud sync no longer stalls on a single failed entry**: when one remote change failed to apply, the whole sync tick used to retry it forever without converging; failures are now logged and the rest proceeds, self-healing next tick.
- **Two machines syncing at once no longer silently overwrite each other**: in the narrow double-write window on WebDAV / local sync folders, both sides used to overwrite each other, both record success, and fork silently forever (without even a conflict snapshot); ownership is now re-verified after writing, and the overwritten side enters the normal conflict flow.
- **The console no longer returns internal errors on odd login cookies**: a stray character in the cookie value used to take admin endpoints down with a 500.
- **Concurrent multi-tab operations no longer stomp each other**: device memory and similar state no longer lose fields; a failed service deletion no longer leaves an unreachable service behind; a concurrent detach no longer resurrects ghost entries.
- **Modal keyboard handling fixes**: stacked modals close only the top one on Esc instead of reaching through and discarding unsaved input underneath; focus is trapped inside while open and restored on close.
- **An expired login no longer pretends to be live**: with an expired session the console used to freeze silently on stale data; it now brings the re-login dialog; closing the config-package panel also stops its background polling.
- **The phone page now shows English on English systems**: language detection used to be dead logic that always produced Chinese; accessibility announcements and a keyboard path for the confirm dialog are added along the way.
- **Keys copied over from another machine no longer get corrupted**: ciphertext from a different machine (especially a different OS) used to be re-encrypted as if it were plaintext, destroying the original value; foreign-machine ciphertext is now recognized with actionable guidance.
- **No more keyless requests while the system keyring is busy**: a failed keyring read used to be treated as "this service has no key" and cached, sending requests that were doomed to 401; the gateway now waits for the keyring to recover.
- **Updates no longer always fail when the system proxy is SOCKS**: SOCKS system proxies produce addresses the built-in network stack cannot use, so updates always failed; SOCKS is now skipped in favor of a direct connection or an HTTP proxy.
- **A batch of robustness fixes in the Windows update / daemon chain**: leftover sweeps no longer miss tray backups; a failed tray replacement degrades to a warning instead of failing the whole update; stopping the tray no longer kills unrelated processes with a matching name prefix; the daemon wait window grows for slow cold starts instead of reporting a false startup failure.
- **ZCode import now finds the current config file**: scanning used to read only the legacy config file, so custom providers of current ZCode versions were never imported; both generations are now merged into one scan.
- **Re-attaching no longer produces meaningless diffs**: equality checks across attach runs are unified (some clients used to leave fake diffs on every rewrite); a leftover `ANTHROPIC_API_KEY` is now cleared when Claude Code attaches through the gateway; Codex config rewrites no longer compress your hand-written formatting.
- **Security hardening**: the desktop / phone console pages gain a content-security-policy baseline; the cloud hub tightens input validation — malformed data no longer leaks internal error text, and pairing codes now use a cryptographically secure random source.

## [1.3.0] - 2026-10-26

Tray lightweight mode, per-service model catalog filtering, a faster console first paint, and background-overhead reductions.

### Added

- **Tray lightweight mode: daily switching without opening the console**: the tray menu gains "Current Service", "Default Model" and "Clients" — switch the active service, change the default model, attach or detach AI clients, and pin a client to a specific service, all from the tray; on by default, uncheck "Lightweight Mode" in the tray menu to collapse it back.
- **The model-list endpoint filters by service**: `/v1/models` gains a `?provider=<service>` parameter that returns the named service's model catalog (previously only the active service's was returned) without touching routing; unknown services get a 404 with a hint.

### Improved

- **The console first paint is faster**: overview data renders immediately from the last snapshot and refreshes in the background, common data is warmed up right after gateway start, and key reads are deduplicated in flight — cold starts and fresh page opens no longer stare at an empty skeleton while probes run.
- **Changing a service's default model now rewrites baked client lists immediately**: changing the default model in the console used to leave the local model lists of clients like dsh stale until re-attaching; clients that follow the service are rewritten right away (restart the client to apply).
- **Gateway logs are pruned by retention**: daily request/audit JSONL log files used to accumulate forever with no disk ceiling; they are now pruned automatically at gateway startup and on a daily timer, keeping 30 days by default. Tune it with `log_retention_days` under `[gateway]` in config.toml (0 = keep everything).
- **Commands that don't touch model metadata start lighter**: the bundled model catalog snapshot (~790 KB) used to be parsed on every command start; it is now parsed on first actual use, so `--help`, `gateway stop` and similar commands no longer pay for it.
- **Saving unchanged configuration no longer rewrites config.toml**: saves from the console or clients used to rewrite the whole file even with no actual change; identical content is now detected byte-for-byte and the write is skipped, avoiding needless disk writes.

## [1.2.3] - 2026-10-25

A wide-screen console layout overhaul and Windows install / update pipeline fixes.

### Improved

- **The console layout breathes on wide screens**: content holds roughly the middle 60% of the viewport on wide windows (comfortable line lengths, no endless stretching) and returns to full width when the window narrows; wider panels such as the schedule editor scroll horizontally inside themselves instead of being squeezed.

### Fixed

- **Repeated double-clicks no longer stack up multiple tray icons on Windows**: the tray used to lose its duplicate guard after running for a while, so every double-click added one more icon; now exactly one icon stays, and repeat double-clicks just open the console again.
- **Tray version no longer lags behind after auto-update on Windows custom install directories**: on machines where the install path was changed during setup (e.g. `D:\Programs\ModelDock`), updating only replaced the main program and left the system tray on the old version; updates now recognize such installer-based installs and refresh the tray along with everything else.
- **Windows upgrades always install back into the path you originally chose**: the auto-update runs fully silently with no path-choosing step, and even if the install record was wiped by a system cleaner, the update lands in the program's current location instead of creating a second install.

## [1.2.2] - 2026-10-25

A slim one-line "In use" strip, explicit attach ports, faster failover on hung upstreams, and a batch of background-overhead reductions.

### Added

- **Explicit gateway port for attaching clients (`modeldock attach <client> --port`)**: with multiple instances running, the auto-detection heuristic could point a client at the wrong instance's port; `--port` now settles it in one stroke.

### Improved

- **The "In use" status card is now a slim one-line status strip**: about half the previous height, leaving more room above the fold; the service name is highlighted in blue, the route source (schedule window / pinned / failover / degraded) becomes a small colored icon chip, the status dot turns amber on failover or degradation, and the line ends with an amber warning when no fallback exists; the model and the client list are no longer shown here (client attribution lives on each service card's "used by N clients").
- **Faster failover when the primary service hangs**: timeout-class failures (typically a proxy or network silently dropping connections) used to be retried once before switching, doubling the worst-case wait; they now go straight to the next candidate service, while millisecond-fast refusals keep their immediate retry.
- **The model-catalog endpoint supports conditional requests**: console / phone polling of the model catalog gets a short 304 response when nothing changed — the repeated serialization of the large table is gone.
- **Lower idle overhead in the background**: device sync and schedule-window checks no longer spawn keychain subprocesses or rescan directories every minute (the hidden per-minute cost with OS-keychain backends is gone), steady-state console polling probes less often, and startup-time background work is spread out instead of piling up.
- **`adapter list` and config-import scans run in parallel**: on Windows the first run no longer stacks each desktop client's registry probe serially (previously up to 20+ seconds in the worst case); total time now roughly equals the slowest single probe.
- **Request-body buffering cap lowered to 16MB by default**: abnormally large requests are rejected earlier (413); if you genuinely send very large payloads (big PDFs / many attachments), add `max_body_mb = 64` under `[gateway]` in config.toml and restart the gateway to raise it.

### Fixed

- **Security update of the bundled HTTP stack**: undici upgraded to 7.30.1, clearing three published advisories (two denial-of-service, one subresource-integrity bypass); the managed Node runtime follows with the 24.22.1 security patch.
- **The menu bar / tray icon no longer goes missing after autostart**: after rebooting, only the gateway used to run in the background — the ModelDock icon (with its console entry etc.) never appeared in the macOS menu bar or the Windows system tray; now the tray is launched automatically once the gateway is ready.
- **A client pinned to a service is no longer hijacked by schedule windows**: after pinning a client card to a service, requests were still switched to the window's target service while a preferred schedule window was active (the pin had no effect — typically pinning service A yet getting service B's "model not supported" error); a pinned client now always goes through its own pinned service, and only falls back along the failover chain when that service is down or in meltdown.

## [1.2.1] - 2026-10-21

One-shot doctor fixes and machine-readable output, the always-visible tray version, the "In use" status card redesign, plus two rounds of performance work.

### Added

- **One-shot fixes in the doctor checkup (`modeldock doctor --fix`)**: findings are tiered — safe ones (starting the gateway, refetching the model catalog, removing dangling profiles) apply automatically (an automatic snapshot runs first); sensitive ones (rewriting a client's gateway target) ask per item (`--yes` skips prompts); decisions that are yours (expired keys, unreachable upstream) stay advisory.
- **Machine-readable doctor output (`modeldock doctor --json`)**: every check carries a stable id and level for scripts and other tools to consume.
- **Three new doctor checks**: the configured port taken by another process (the gateway would drift to a different port on start), a corrupt secrets store, and broken config-dir watching (the scenario where gateway hot-reload silently dies).
- **Current version always visible in the menu bar / tray**: the macOS menu bar and Windows tray menus now show "ModelDock vX.Y.Z" as the first item; the "up to date" and "new version" dialogs from "Check for updates" also include version numbers (e.g. 已是最新版本 v1.2.3。 / ModelDock 有新版本 v1.2.4（当前 v1.2.3）), so you no longer need to run an update check just to find out which version you are on.

### Improvements

- **The "In use" banner is now a status card**: the active service name becomes the page's visual anchor with a breathing green status dot; the route source (schedule window / pinned / failover) turns into a small colored icon chip; "Next failover" gets its own readout on the card's right edge — who is serving and where traffic fails over to are readable at a glance; stacks automatically on narrow screens.
- **Service switching and the overview feel snappier**: switching a service writes to disk once (previously two full-file writes plus two snapshots); the overview's key checks run in parallel — no more periodic stalls with system keychains.
- **The CLI responds faster**: command modules now load on demand, so `--help`, `gateway stop`, and friends print noticeably sooner; `status` / `doctor` probe clients in parallel.
- **Smoother, lighter console and phone page**: the request log no longer rebuilds its whole table every 5 seconds when nothing changed (no flicker, selection and copy undisturbed); the phone page supports conditional caching, pauses polling in background tabs, and refreshes immediately on return; high-frequency reads such as the model catalog are memoized, so steady state no longer rescans the disk.
- **"Fetch models" stops waiting a full minute after a failure**: when an upstream is unreachable the failure is cached briefly, so retries return immediately; changing the config or the key invalidates the cache right away.

### Fixed

- **MiMo Code attaches with full model metadata**: the models' context limits and image support used to be written in a format MiMo Code could not read, so it saw none of them; they now follow the official schema.

## [1.2.0] - 2026-10-20

An independent "in use" status bar and truthful routing info, plus one-click import card fixes and richer candidate annotations.

### Improvements

- **"In use" gets its own status bar**: moved out of the route config card to a standalone bar above "My services" (soft background with a left accent stripe) — the effective service, model, and source are visible at a glance, with "Next failover: <service>" appended, so who is serving now and where traffic goes on failure read in one line.
- **Richer import-candidate annotations**: candidates on the same host but a different endpoint are annotated as "same site as existing service X"; same-address dedup no longer lets a keyless candidate outrank one that has a key.

### Fixed

- **The one-click import card no longer keeps popping back**: the dismiss list is now remembered server-side (it used to live in the browser, so a different browser or a cleared cache resurrected it); later changes such as deleting a service no longer bring the card back.
- **Keyless import candidates are no longer swallowed**: one-click import only carries candidates that have a key; keyless ones are listed separately and annotated, carried only via an explicit "import all anyway"; a card with only keyless candidates no longer pops up at all.
- **"Next failover · Auto" no longer misreports**: failed requests no longer count toward latency probing — a fast-failing service used to pose as the "fastest" and jump to the front of the auto candidate chain; when a pin is not actually in effect, the dropdown now labels the real direction instead of parroting the pinned target.

## [1.1.5] - 2026-10-19

The Windows tray ships again and the update pipeline gets hardened, plus a batch of fixes for ZCode attaching, route-state consistency, and upstream error readability.

### Fixed

- **The Windows tray icon is back**: Windows packages from v1.1.2 through v1.1.4 silently shipped without the tray program due to a build defect — no ModelDock icon appeared in the system tray after upgrading; this release fixes it and the tray shows up again.
- **Slow large-package updates are no longer interrupted by a second start**: when a download ran past one hour, starting an update again would interrupt the in-flight one and the two installs overwrote each other; an update that is still progressing is now left running. The Windows tray follows the same rule — the menu grays out as "Updating…" while an update is in flight, and repeated clicks are refused.
- **"Check for updates" from the web console and tray also follows the system proxy**: the v1.1.4 proxy fix only covered the command line — on system-proxy (VPN) machines the web/tray check still failed to reach GitHub; it now behaves the same as the CLI.
- **The console recovers by itself after a failed first load**: when the first screen failed during a gateway restart window or a cold-start timeout, the page stayed on an empty skeleton forever; it now retries automatically and recovers.
- **Deleted models no longer reappear when adding a service**: rows removed from the model list now stay removed after saving; previously deleted preset models were filled back in on save, no matter how many times you deleted them.
- **Adding Zhipu GLM · bigmodel no longer pre-fills the Anthropic endpoint**: Zhipu's bigmodel API no longer offers an Anthropic-compatible interface, so selecting this service now pre-fills the OpenAI-compatible address instead of creating a service that could never connect.
- **"In use" is consistent everywhere**: service-card badges, the top "In use" line, the mobile page, and model lists now follow the same effective route — when a schedule window moves traffic to another service, they all move together (no more "DeepSeek at the top, Volcano Ark on the card").
- **Scheduled windows now say why they are not active**: when the primary is pinned manually, or the target is offline or circuit-broken, the schedule pill no longer shows green — it says "pinned" or "target unavailable".
- **The model follows the service**: when a schedule window or manual pin switches the primary, its default model and model mapping now come from the target service's own profile instead of sending the old service's model name to the new upstream; direct mode still uses the default route.
- **zstd-compressed upstream errors are now readable**: some upstreams compress error bodies with zstd, which the gateway did not decompress — clients saw only mojibake; bodies are now decompressed so the upstream's real message is shown.
- **Clearer hint when the upstream rejects a model name**: when an upstream answers 400 for a model it does not recognize, the error now suggests checking the model name or refreshing the model catalog instead of showing only a generic message.
- **ModelDock is invisible after attaching ZCode (and your own providers vanish too)**: the API format written into ZCode used a value it does not recognize, so ZCode discarded the whole custom-provider config; ModelDock now writes the format ZCode expects and shows up in the model picker right after attaching.
- **Attach status no longer shows a false green light**: when the file contains an entry ZCode rejects, the console now says the whole config will be ignored and which field to fix, instead of just reporting "pointing at the gateway".
- **Attaching a Responses-protocol service**: both direct and gateway mode now target the Responses API instead of being treated as an Anthropic endpoint and failing with 404.

## [1.1.4] - 2026-10-18

A batch of update-pipeline fixes: checks and downloads follow the system proxy, concurrent updates no longer interfere with each other, and dsh / ZCode attach status no longer misreports.

### Fixed

- **Update downloads stall at 0%**: the updater ignored the system proxy — with Clash or similar running it still connected to GitHub's download CDN directly and sat at zero progress on mainland networks; the local proxy is now auto-detected per machine (environment variables / macOS system proxy / Windows registry — nothing hardcoded) and the check plus downloads go through it. Set `MODELRDOCK_NO_SYS_PROXY=1` to disable.
- **No more false "waiting timed out" during healthy updates**: the console waited on a fixed 5-minute total clock, flagging large packages on slow links; it now keeps waiting as long as progress advances and only flags after 10 minutes of no movement.
- **dsh / ZCode falsely warn "client file points elsewhere"**: when an OpenAI-protocol service was pinned, the attach-status check still compared against the old gateway address without the `/v1` suffix, so the newly written address was misread as "written by another ModelDock instance" and "Rewrite for this gateway" could never clear the warning; both canonical gateway addresses (with and without `/v1`) are now recognized.
- **Latency-test failures no longer blow up the services list**: failure details used to stretch the service row across the page; they now clamp to a single inline line (hover for the full text, click to copy it) and lead with "cause → suggestion" instead of a raw JSON dump.
- **The tray "Update now" log is no longer garbled**: when an update was started multiple times, the log writers overwrote each other's positions, turning the whole file into mojibake; the log is now written in append mode (with a timestamped separator per run), so every run stays readable.
- **Updates can no longer be started twice at once**: clicking "Update now" while a previous update is still running now shows a wait prompt instead of launching a second updater (two updaters would stop the gateway and overwrite the install over each other); repeating the command line gets a clear error as well.

## [1.1.3] - 2026-10-17

A batch of dsh onboarding and gateway forwarding fixes: dsh attaches cleanly on both old and new releases, requests to OpenAI-protocol services no longer 404, and editing a service no longer resurrects cleared endpoints.

### Fixed

- **Requests fail after attaching dsh / ZCode to an OpenAI-protocol service**: in gateway mode the client's requests were always forwarded along Anthropic-style API paths, so OpenAI-protocol services answered 404 outright; requests are now forwarded in the service's own protocol, and both kinds of services work.
- **Attaching fails on newer dsh releases**: newer dsh validates credential files more strictly — the credentials ModelDock wrote were missing a required version header and got rejected wholesale, leaving dsh unable to connect; the header is now written, so both old and new dsh attach cleanly.
- **dsh-attached models fail with 400 "INVALID_REQUEST"**: dsh by default sends a "disable thinking" parameter that thinking-built-in models (such as the GLM series) reject outright; the parameter is no longer sent and chats work again. The thinking selector in dsh no longer offers an "off" level for these models (the model's own default behavior applies).
- **Client errors show up as garbage text or "terminated" with no real cause**: when an upstream returns a compressed error body, the gateway used to relay it verbatim, leaving clients with mojibake or a failed decompression; error bodies are now decompressed before forwarding, so the upstream's real message (e.g. "this model does not support disabling thinking") is visible.
- **Endpoints you cleared in the service editor come back on their own**: the edit dialog used to auto-refill empty protocol-endpoint lines from the vendor preset matched by the service's host — a deleted endpoint resurrected on the next edit, and saving right after could silently flip the protocol back; the editor no longer auto-refills, and an empty line now simply means "not using this protocol".

## [1.1.2] - 2026-10-14

Windows tray update fixes and update-experience polish, plus instant refresh for the console's schedule panel.

### Added

- **The whole update flow is now visible**: clicking "Check for updates…" in the tray immediately shows a "Checking…" panel (previously it waited silently for up to 15 seconds, feeling like a dead click); applying an update upgrades to a progress window/progress bar — download percentage and size, verify, swap, and restart stages are all visible.
- **Update checks no longer hit GitHub every time**: while the gateway is running, the tray and console share one check cache (24h cadence, failed checks retry after 30 minutes); with a warm cache a click returns instantly. Only when the gateway is down does the tray fall back to a direct CLI check.
- **No more double-clicking during a check**: the menu item grays out as "Checking…" while a check is in flight; a timed-out check also explains itself in a dialog instead of staying silent.

### Fixed

- **"Update now" from the Windows tray is fixed**: updates started from the tray menu always stalled halfway — the updater was stopped along with the tray while preparing to install, so the install never began and everything looked unchanged after "updating"; the flow now runs to completion, and the gateway and tray return on the new version automatically.
- **Cleaner update notes in the Windows tray**: the update dialog now shows a short summary (the full details remain one click away on the release page), and the operation hint no longer appears twice.
- **No more blurry tray UI on high-DPI screens**: tray dialogs render at the system's scaling factor, so text is crisp again on Win11 machines at 125% / 150% scaling.
- **Schedule panel's service list updates instantly**: after adding or removing a service in the web console, the schedule panel's "Pick a service" dropdown follows immediately — no page refresh (or collapse/re-expand) needed.

## [1.1.1] - 2026-10-14

Fixes the v1.1.0 console layout regression and makes long-running gateways receive update reminders in time.

### Fixed

- **Update reminders no longer miss releases on long-running gateways**: the check previously ran only at gateway startup, so a gateway that stayed up never learned about newer releases; the console now auto-rechecks while open (still on a 24h cadence), and a failed check retries after 30 minutes instead of occupying the 24h window.
- **Console page layout fixed (v1.1.0 regression)**: an extra closing tag in v1.1.0's page markup ended the container early, leaving the services area without its centered width and a blank strip at the top of the page; the original layout is restored.

## [1.1.0] - 2026-10-13

"Moving house" is consolidated into one Config package entry, existing configs can be re-imported anytime, and dev-sandbox operations no longer touch the production instance.

### Added

- **One "Config package" entry for import & export**: the former "Export package" button on the status row becomes "Config package", opening one dialog with export and import directions. Export offers three ways — Nearby computers (shows LAN reachability, with a one-click enable of the mobile console so the other computer can pull directly), Export a link (10-minute one-time), and Export package file; import is no longer "gone after first use", and a list of what will be imported is shown for confirmation before anything is replaced. The share-link entry also moves out of the mobile-console panel into the open.
- **Re-import existing configs anytime**: after clicking "Not now" on the legacy-config banner, the import entry used to disappear from the UI entirely; the add-service dialog now has "Import existing configs from local apps…" with checkboxes for the services to bring in.
- **Paste share links on mobile too**: the mobile console's package import accepts a pasted share link in addition to picking a file (the link carries its own passphrase, used automatically).
- **One-click import now covers far more apps**: legacy-config import grows from 4 sources to 11 — newly supported are Codex CLI, OpenCode, MiMo Code (shared with the MiMo desktop app), WorkBuddy, claude-code-router, Crush, and Gemini CLI relays; Codex / Gemini profiles in newer cc-switch versions are no longer missed. The first-run wizard and the web banner pick them up automatically.
- **Import channels from one-api / new-api**: `modeldock import --from oneapi --url <site> --token <system access token>` bulk-moves channels from your self-hosted relay site into ModelDock (generate the token under "Personal settings → System access token" on the site); only OpenAI-compatible / Anthropic channels are imported — ones ModelDock cannot reach directly (Azure, native Gemini, etc.) are skipped with the reason shown.

### Fixed

- **Menu bar icon rendering fixed (macOS)**: the tray icon's "M" mark previously showed white blotches/holes; it now uses a round-stroke mark from the same source as the app icon, staying clean on any menu bar background.
- **CLI commands respond faster**: CLI commands no longer load unused networking and interactive components at startup, so everyday commands produce results sooner.
- **The dev sandbox no longer affects production**: resetting/cleaning data, uninstalling, or installing start-at-login inside the dev sandbox (`scripts/run_dev`) could previously reach the production instance — deleting production's OS-keychain keys (showing up as sudden 401s), killing the production gateway process, or removing the `modeldock` command-line entry. Sandbox keys are now stored entirely inside the sandbox directory and never touch the OS keychain; start-at-login registers under a separate label; machine-wide process sweeps and command-line entry operations in the sandbox only ever affect the sandbox itself.
- **The tray's "Cleanup finished" dialog keeps its buttons reachable (macOS)**: after cleaning data, the dialog shows only the conclusion lines with buttons always on screen; the full process output is saved to "~/Library/Logs/ModelDock" (a timestamped log file) — click "View full log" in the dialog to open it. Previously the entire execution output was stuffed into the dialog, pushing the buttons off-screen.
- **Failed cleanups show the error directly**: the result dialog now distinguishes success from failure; on failure it shows the error from the end of the output and the same "View full log" entry — previously failures were also titled "Cleanup finished", with errors buried in long output.
- **Key changes take effect immediately**: after swapping a service key from the CLI (or on another instance), the running gateway previously kept using the stale key until restart — showing up as sudden 401s; config hot-reload now refreshes keys along with the rest.
- **Long-context requests forward faster**: for services with a default model, every request body was fully parsed to decide whether to rewrite the model name — large bodies (long conversations can reach several MB) slowed other concurrent streams on the same instance; requests whose model name needs no rewrite now pass straight through.
- **Concurrent config writes from multiple ModelDock processes no longer overwrite each other**: the config write lock now verifies ownership and secret-file writes gained a cross-process lock; a corrupted config or secrets file yields an actionable "how to fix" message instead of an internal error.
- **A broken custom presets file no longer crashes startup**: a malformed `presets.json` now produces an error naming the problem; a mis-classification of some clients' "supports image input" capability is fixed.
- **Detaching dsh no longer removes your own config entries**: an index miscalculation on detach could previously delete adjacent user entries or leave stale config; also fixed the importer dropping all results when a single dsh patch file is corrupt.
- **One-command updates are more robust**: an update subprocess exiting abnormally no longer wedges the "updating" state or takes the gateway down; on Windows, running from a PATH copy no longer attempts a silent self-copy (previously failing silently on every double-click).
- **Sync watcher errors no longer take the gateway down**: an async error from file watching used to become an uncaught exception killing the gateway process; it is now recorded in the sync state and self-heals next cycle.
- **CLI and web console "add service" behave identically**: the two paths were separate implementations with subtle drift (service ID derivation, gateway port resolution); they are now one implementation.
- **Windows polish**: path display correctly abbreviates to `~`; `config edit` opens even when the editor path contains special characters; dsh-related copy follows the UI language.
- **"One-command update" fixed for Windows installer users**: `modeldock update` previously misidentified an installer-based install as a bare binary and replaced the main program with a raw zip download — leaving the uninstaller registration stale and the tray app un-updated; the install shape is now detected correctly and updates go through the installer's silent mode.
- **No more leftover upstream keys in client config after switching direct → gateway**: with an x-api-key style upstream (e.g. official Anthropic), the real upstream key written into settings.json in direct mode previously stayed there after switching back to gateway mode; it is now removed on switch, returning key custody to the gateway.
- **Model switching follows again after re-attaching a direct client**: running attach again on a client currently in direct mode (doctor also suggests this) previously left direct model mappings that overrode the gateway's model rewriting — "I switched services but the model didn't change"; re-attaching now cleans up direct leftovers automatically.
- **All-day schedule windows no longer lose the last minute**: an all-day window written as 00:00–23:59 was previously judged inactive during 23:59:00–23:59:59 each day, falling requests back to the default service; that minute is now included, treating 23:59 as "end of day".
- **dsh no longer rewritten when nothing changed**: scheduled switches / periodic re-calibration previously rewrote dsh config and produced meaningless snapshots every time, eating into the rolling snapshot budget; unchanged content is now skipped.
- **Weak sync passphrases get a warning**: a passphrase shorter than 8 characters or all digits now shows a non-blocking hint suggesting a mix of letters, digits and symbols.
- **Detach & cleanup no longer dump long config-diff records**: when restoring clients, ModelDock's internal leftover-config cleanup now prints only the result line — that diff preview belongs to the confirmation step and is no longer echoed in non-interactive runs and dialogs; confirmation-needed flows such as attach still display it as usual.
- **The update-check dialog body is capped**: overlong release notes are truncated automatically instead of stretching the dialog off-screen.

## [1.0.0] - 2026-10-11

ModelDock's first public release: bring every AI client's upstream configuration into a local gateway for unified hosting — switching services, automatic failover, and key custody all happen in one place, with zero changes to client configs.

### Changed

- **Updates no longer require a configured token**: `modeldock update` can now check for and install new versions anonymously (the repository is public); previously it refused to update without a GitHub token. The token is now optional — only needed when the update source points to a private repository; configuring it raises the query rate limit from 60/hour to 5,000/hour.
- **Update downloads go through mirror acceleration**: downloads try gh-proxy → ghfast → GitHub official in order, making them faster and more reliable on Chinese networks; the SHA256 verification list always comes from GitHub official — mirrors only accelerate, never participate in integrity verification. Customize via `[update] mirror` in config.toml, or set it empty to disable.
- **More providers ship with built-in model catalogs**: presets for Alibaba Cloud Bailian (Qwen3.8 series), SiliconFlow (popular hosted models), and Xiaomi MiMo (v2.6 series) now include default model lists — pick models right after adding a service, no need to click "Fetch models" first; Zhipu z.ai adds GLM-5.3-FlashX.
- **Node version requirements surface immediately**: when installing an AI client whose dependencies require a newer Node than yours (npm EBADENGINE warning), the install result names the required version and offers two paths — upgrade the system Node and "Re-detect", or set `MODELRDOCK_NODE_VERSION` to a higher version and reinstall; previously this warning was buried in the install log and only surfaced when the installed client wouldn't run.
- **The add-service dialog now matches the edit page width**: both shells use the same dialog width variant (680px), so the fetch panel's search box spans the full row on the add page too and "Existing" badges are no longer clipped at the right edge; previously the add dialog was 60px narrower with a half-width search box. Styles are now defined in one place — future width tweaks touch one spot.
- **The /model picker lists only your gateway models**: after attaching Claude Code in gateway mode, the picker lists exactly the models you fetched and filtered for the current service (display name + source service); built-in tiers like Opus / Sonnet no longer appear, with a fixed "Default" entry kept at all times; switching services rewrites the list automatically — reopen a session to see the new one. Detaching restores the config; your own allowlists / curated tables are unaffected.
- **The direct-mode model picker works out of the box**: attaching Claude Code in direct mode makes the /model picker list all of that service's models (1M-context models labeled), writing only the necessary config; switching direct services rewrites the model config to the new service's models, leaving no stale model names behind.
- **The gateway implements /v1/models locally**: it returns the current service's model catalog (display name + model ID) instead of proxying the request upstream — the upstream catalog isn't the one you filtered, and the upstream may not implement the endpoint at all; any client with model discovery enabled gets its list from here, following pinned routes and manual switches.

- **Installed clients can be uninstalled in one click**: npm-based clients (Claude Code / Codex / dsh / OpenCode) get an "Uninstall" button on their "Installed, not attached" cards, completing the lifecycle symmetrically with "Install & attach" — sandbox instances uninstall only the sandbox copy, real-machine instances explicitly uninstall from the global environment; attached clients must detach first, and the empty config written during install is cleaned up together with the uninstall.
- **Claude Code works out of the box in gateway mode**: client configs no longer need any model environment variables pre-written — built-in model names emitted by Claude Code (claude-sonnet-*, etc.) are rewritten by the gateway to the current service's default model; previously such names passed through untouched and requests failed outright.
- **Switch services, models follow instantly**: whichever service a manual switch / scheduled switch / failover lands on, Claude Code's requests automatically use that service's models — zero client-config changes, no restart needed, and running sessions pick up the new service immediately — the model change happens gateway-side, not client-side.

- **Service IDs are easier to recognize**: adding a service derives the ID from the vendor's short name (e.g. deepseek, deepseek-2), so names with protocol suffixes like deepseek-anthropic-4 no longer appear; already-added services keep their names, unaffected.
- **Adding a service no longer fetches models on its own**: providers with complete built-in catalogs (like DeepSeek) no longer fetch models in the background when added, and the success message no longer tacks on "model list not fetched"; click "Fetch models" whenever you want.
- **Clients installed in the dev sandbox no longer touch the real machine**: clicking "Install & attach" in the dev-sandbox console for npm-based clients (Claude Code / Codex / dsh / OpenCode) really downloads and installs, but entirely inside the sandbox — the real machine's global environment and installed clients are untouched; to start over, just delete the sandbox directory.
- **Clients the sandbox can't install say so**: clients whose install method is a third-party script (like the MiMoCode official installer) are no longer executed inside the sandbox — they are clearly reported as unsupported with manual-install guidance, so a test install can't quietly write to the real machine.
- **Toasts no longer cover the "Add model service" button**: success / error toasts moved to the bottom-left of the page, so the bottom-right ＋ and pagination buttons stay clickable; the phone compact console mirrors this.
- **The "dev sandbox" badge is unmistakable**: the header's dev-sandbox marker now uses an amber warning style (outline + light fill) instead of drowning in status text; it works in both themes and both UI languages.

### Fixed

- **Kimi model parameters filled in**: adding a Kimi / Moonshot service now ships complete parameters for K2.7-Code, K2.7-Code Highspeed, and K2.6 (max output 32K, etc.), with the same "supports image input" badge as K3 — previously these had blank parameters and vision had to be checked manually; existing services can click "Fetch models" to update.
- **Uninstalling in the sandbox resets the card state**: after uninstalling npm-based clients (Claude Code / Codex) in the dev sandbox, the card correctly returns to "Not installed" and can be reinstalled — previously the same command on the host machine made the sandbox believe it was still "Installed", so uninstalling looked like it never happened.
- **In-dialog errors are no longer blurred by the overlay**: the fetch-models validation and failure messages in the add / edit dialogs, and every failure message of the update dialog, now appear in the dialog's bottom-left corner; the "Copied" feedback for copying a link in the share dialog now flips on the button and the address entry instead — previously these messages ran to the page's bottom-left and got smeared by the dialog's frosted overlay.
- **The status pills follow the language switch**: the row of status pills ("Auto routing / failover-to-fallback / automatic fallback chain / auto-start / phone remote") previously stayed Chinese no matter what; they now switch immediately when you change the language, in both directions.

- **Manually typed model names no longer get lost**: model names typed into the "New model ID" box while adding a service now take effect on save even without clicking the inline "Add" button; previously they were silently dropped and even triggered one unnecessary auto-fetch.

- **DeepSeek is just called DeepSeek**: picking DeepSeek when adding a service no longer appends "(Anthropic compatible)" — the preset ships all three protocol endpoints, so the name needn't be pinned to one protocol.
- **Three endpoint fields, each its own**: add / edit service protocol endpoints are now three stacked rows — Anthropic API, OpenAI API (/v1), Responses API (/responses) — fill whichever the vendor supports; custom services no longer need to pick a "default endpoint" protocol first.
- **Model parameters can follow upstream updates**: after fetching models in the edit dialog, entries whose parameters differ from the fetched list are marked "Updatable" — click "Apply selected" to sync context / max output / vision from the fetched data, no more delete-and-recreate or manual typing.
- **You choose what gets updated**: entries with matching parameters are skipped automatically; unchecked rows stay as they are, and parameters the upstream didn't return are never cleared.
- **Result messages stay readable**: apply results now show in the edit dialog's bottom-left corner instead of behind its frosted overlay.
- **In-dialog errors are no longer invisible**: fetch-models failures, saved-key read failures, and similar now display in the dialog's bottom-left corner; the duplicated title in the add-service dialog is gone too.
- **Overlong model IDs no longer wreck the table**: model lists and fetch results in the edit service dialog ellipsize overlong IDs per column (hover for the full text), and numeric columns stay aligned; if the dialog is too narrow, it pans horizontally inside.
- **"Existing" rows in fetched lists render correctly**: fetched entries matching the list below previously rendered as a broken row with number boxes pushed outside (the hint text was missing a quote and swallowed an inline badge); they now render on a single line with the full hint on hover, correct in both UI languages.
- **Table headers re-stick on scroll**: in the edit / add service model tables, fetch results, and the failover table, headers stick to the top of the dialog while scrolling and hand off after each table's last row — each table sticks its own header; a previous UI fix had accidentally broken this.
- **Fallback services default to passing the model name through**: picking a new fallback in the failover order now defaults "Model used" to "pass through the original model name" instead of jumping to that service's default model; pick a rewrite manually when you want one.
- **Request-log headers stay visible while scrolling**: logs longer than one screen scroll inside the card with headers (time / client / service…) pinned at the top; short lists keep the scrollbar-free look.
- **The Windows installer speaks the system language**: the setup wizard and uninstall prompts follow the system language — Simplified Chinese on Chinese Windows (bundled official Chinese language pack), English fallback on other languages.
- **The edit dialog no longer pre-fills the wrong plan's endpoint**: when one vendor has multiple plans (e.g. Volcano's Coding Plan vs Agent Plan), the edit dialog matches the preset by service endpoint instead of filling in another plan's URL.
- **Detaching a direct connection succeeds on the first try**: fixed an error when detaching direct mode and restoring the original config.
- **The "Add model service" button's tooltip is fully visible**: the tooltip on the bottom-right ＋ is no longer covered by the pagination button next to it.
- **The Windows dev restart script starts normally**: fixed `scripts/run_dev.bat` failing to start with a spurious `"was unexpected at this time"` batch parsing error.

### Gateway & routing

- **Local API gateway**: every AI harness points its base_url at `http://127.0.0.1:8687` once — from then on, switching providers and adjusting model mappings happen on the ModelDock side, instantly, with zero client-config changes and no real upstream keys in client config files.
- **Multi-protocol forwarding**: the upstream protocol is recognized per service (Anthropic / OpenAI-compatible, etc.); SSE streaming passthrough, token usage accounting (accurate across multi-byte characters split over chunk boundaries), upstream connection reuse, and HTTP proxy support (including authenticated proxies).
- **Automatic failover**: when the primary service is unreachable, rate-limited (429), or out of quota (402), traffic switches to a backup automatically — manually configured fallback chains take priority; without one, candidates are auto-generated from schedules, priority, and measured latency (automatic fallback chain); exhausted / failing services are briefly circuit-broken instead of being hammered repeatedly.
- **Scheduled switching**: services change automatically by time of day, with separate behavior for weekdays / weekends / statutory holidays (built-in Chinese holiday calendar, make-up workdays counted as weekdays, windows crossing midnight counted from the start day); the console and the phone show the same "current / next window" view.
- **Client pinning & direct mode**: a single harness can pin its own service or model; or a client can go "direct", reaching the upstream without the gateway.

### Harness onboarding

- **Built-in adapters**: Claude Code, ZCode, dsh, Codex, OpenCode, MiMo Code, MiMo Desktop, WorkBuddy, generic env — `modeldock attach <harness>` shows the diff first and writes after confirmation; `detach` / `restore` revert to the pre-attach config in one step.
- **Zero writes before attach**: existing client configs are read-only until you attach; every write is auto-snapshotted for rollback anytime.
- **Declarative adapter packs**: the `[adapter_packs.*]` section of `config.toml` onboards new clients with zero code.
- **One-click client install**: works even without Node.js on the machine — a managed Node runtime is downloaded and added to PATH (regional mirror or official source); dsh and MiMoCode get guided auto-install.

### Keys & security

- **Centralized key custody**: upstream keys go into the platform's secure backend (macOS Keychain / Windows DPAPI / Linux Secret Service), with a machine-bound-encryption fallback when no keyring exists; existing plaintext migrates automatically; management surfaces never return key plaintext.
- **Console access security**: admin operations require login; tokens can be rotated anytime (`modeldock gateway rotate-token`); login survives restarts, with device memory support.
- **Local-only boundary**: the gateway listens on `127.0.0.1` only — never open to the LAN / remote; request logs record metadata only, never prompts.
- **Safe writes**: config writes are atomic (temp file + rename, 0600) with automatic snapshots beforehand.

### Config migration & multi-machine sync

- **Encrypted config package**: `modeldock config export / import` — a passphrase-encrypted full-package migration of services, routes, custom presets, and schedules, keys included; filenames carry a timestamp; consistent across the browser / phone / CLI entry points.
- **LAN direct transfer**: one-time share links (passphrase hidden in a link fragment, valid for 10 minutes, void after one fetch) and "nearby computers" discovery for point-and-click import.
- **Multi-machine auto-sync**: `modeldock sync setup` connects a WebDAV drive or a local sync folder (Google Drive / iCloud / OneDrive / Nutstore…); local changes push within 3 seconds and the remote catches up within minutes; conflicts auto-snapshot so nothing is lost.
- **Cloud hub (optional)**: self-host a VPS control plane that aggregates each machine's service catalog; manage all devices from a single phone page and switch services remotely.
- **Existing-config migration**: auto-discovers and imports existing cc-switch / Claude Code / dsh / ZCode configs (keys come along).

### Operations & upgrades

- **Auto-start on boot**: `modeldock gateway install` registers a resident service (macOS LaunchAgent / Linux systemd / Windows startup folder) — launches on login, restarts on crash.
- **One-command upgrade**: `modeldock update` does download → SHA256 verification → replace → gateway auto-restart in one command (`--check` to look without installing); menu bar / tray / Web console surface new versions with update summaries.
- **Tray resident**: a macOS menu bar / Windows tray entry — open the console, toggle auto-start, view logs, clean up data in one click (equivalent to `modeldock reset --deep`).
- **Diagnostics & import commands**: `modeldock status` overview, `test` end-to-end connectivity self-test, `doctor` per-harness checkup with fix suggestions, `logs -f` live logs, `import` existing-config import.

### Web console

- **Desktop console** (`modeldock ui` or the gateway homepage): overview dashboard, one-click route switching, schedule editor, new profiles, key replacement, provider preset library (built-in presets + `~/.modeldock/presets.json` custom extension), endpoints auto-prefilled by protocol (Anthropic / OpenAI / Responses), online upstream model catalog fetching with limit auto-fill (built-in library of 220+ providers and 8,000+ models, refreshed every 7 days), live logs, auto-routing panel, dark / light theme switching.
- **Phone compact console**: open by scanning a QR code on the same LAN (add to the home screen as an app) — view status, switch services, adjust auto-routing, and export / import config packages as a cross-network courier.

### Internationalization

- CLI output, errors, help, and gateway messages are fully bilingual: Chinese by default, with `--lang en` / the `MODELRDOCK_LANG` environment variable / `config.toml language` for persistence; the Web console top bar switches anytime.

---
[1.8.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.8.2...v1.8.3
[1.8.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.8.0...v1.8.1
[Unreleased]: https://github.com/ObsidianTrine/model_dock/compare/v1.9.2...HEAD
[1.9.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.9.2...v1.9.3
[1.9.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.9.1...v1.9.2
[1.9.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.8.3...v1.9.0
[1.8.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.7.3...v1.8.0
[1.7.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.5.2...v1.6.0
[1.5.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.4.3...v1.5.0
[1.4.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.2.3...v1.3.0
[1.2.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.5...v1.2.0
[1.1.5]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.4...v1.1.5
[1.1.4]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.3...v1.1.4
[1.1.3]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.2...v1.1.3
[1.1.2]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/ObsidianTrine/model_dock/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/ObsidianTrine/model_dock/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/ObsidianTrine/model_dock/releases/tag/v1.0.0
