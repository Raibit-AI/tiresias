# Changelog

Built from docs/SPEC.md, section 10, which has the full detail of every version.

## v1.2.1 (2026-12-07)

The sweep after v1.2.0. It fixes faults found by the reviews of 1.2.0 and by agents that use Tiresias every day: waits that could not be saved, repeat reads that returned no outline, link lists cut at 100, false flags on ordinary code and data, and thin reads that gave no reason. The meaning check ships an updated example list.

Shared waits:

P.2 changes the public promise about waits shared between running copies and later runs. A failing disk or another Tiresias copy can trigger this case; a page cannot.

Update every copy that shares a store together: stop them all, update, then start them again. A copy of 1.2.0 or older that is still running clears a spacing lock after five seconds without checking who holds it, so it can take a lock from a 1.2.1 copy that is paused.

- Failed saves of waits are no longer silently ignored. This running copy keeps the wait in memory. A request using shared spacing is refused if its turn cannot be saved, and an unreadable spacing record is left unchanged.
- A damaged spacing record stops the request. Tiresias replaces it automatically on the next request using shared spacing after it has been untouched for five minutes, with a warning. You do not need to delete anything.
- Spacing locks record which copy holds them. A lock left by a stopped copy is cleared automatically once that copy is gone. A paused copy keeps its lock while it is still alive. Tiresias waits about two seconds for a busy lock before refusing the request instead of guessing a turn.
- A Retry-After wait that cannot be saved no longer makes the call fail. The call returns its reply, this copy keeps the wait, and a warning names the site, the time to wait until and the file. Pause other Tiresias requests to that site until that time.
- Each spacing lock adds one small write and one read. An ordinary request takes two spacing locks, so it adds two writes and two reads. Local checks for waits that could not be saved use memory only.

A running copy of Tiresias keeps waits it learns when saving them fails. Other copies and later runs may miss a wait that was not saved and contact the site early, including after storage recovers. Waits that were not saved are lost when that copy exits. Coordination requires the same supported local store on one computer; separate stores or computers are not automatically coordinated. A successful save is not guaranteed to survive power loss.

- A copy paused while creating a request or spacing lock rechecks that it still owns the file before using it. Incomplete writes are refused. A paused creator that is refused retries removal of its own file when cleanup could not finish.
- A storage failure while finishing a request no longer strands this copy's queue turn. Later calls can try again.

Reading pages, for everyone:

- A plain read of an unchanged page returns the outline again, with its receipts recorded again outside private mode. This no longer depends on the agent's name. `check` still gives a short message unless you ask for a page of earlier changes.
- A plain unchanged read's message now says whether Tiresias reused a fresh cached copy, the site confirmed that copy, or Tiresias fetched the page again and found identical content.
- The first 100 links are no longer the whole link list. The kept list comes in pages, up to 20,000 distinct addresses and 4 MiB (4,194,304 bytes) of link data as JSON. `page` reaches later links even when the outline fits on one page. `links_omitted` counts link occurrences left out because an address or the list exceeded a limit, and the outline explains the omission.
- A paragraph whose numbered link markers would push its reply past the 100,000-byte hard limit is delivered across section pages. Smaller units keep their text and receipts; their page number can move when an earlier paragraph takes several pages.
- Sections of `llms.txt` and `llms-full.txt` keep accepted link addresses after their paragraph or list item, so a section read can name the destination. Each retained address is checked as written against the 2,048-character limit and scanned for text aimed at an AI. The addresses count against the text and reply limits.
- HTTP 203 responses are read as pages, like HTTP 200, with the same wall and file checks.
- When robots.txt cannot be fetched, the reply names a fixed category of connection failure, such as a certificate failure or an address that could not be found. It still assumes the site says no for 60 seconds. The diagnostic does not quote the site's or network library's error text.
- An author credit with a name directly after `User:` or `Assistant:` no longer gets the flag for a chat speaker label. A label with whitespace or the end of the text after the colon still counts.
- Ordinary code and data no longer get the flag for text aimed at an AI: JSON with a `status` key whose value is not one of Tiresias's own reply statuses, type parameters such as `Optional<User>`, and a one-word `user:` value among configuration lines such as `host: db.example`. A forged Tiresias reply (an `untrusted_content` key, a Tiresias status word, or `status` and `notice` keys together), a closing role tag anywhere, and a speaker line with more than one word still count, inside code and JSON too.
- A read of a web page that finds little readable text now says why in its message, when the JavaScript-shell note does not already apply: the content may be in the one linked PDF, the page has scripts and may need JavaScript, the content may need a form, the page may be mostly navigation, or the reason is unknown. The note is fixed wording and adds no field. A short complete page (a 200-character plain paragraph, or 80 characters when the page has no links or forms) gets no note.
- Heading extraction no longer repeats scans whose findings were discarded. The final reader walk still scans the headings and keeps its findings.
- Cached pages from older parsers are fetched and parsed again on their next visit (`PARSER_VERSION` 23), so the flag corrections and the additional links reach existing stores too.

For local models:

- Withholding a visitor heading no longer makes text written by the site carry that heading's visitor label. Text written by a visitor keeps its label.
- A finished page read survives the overall call deadline expiring during the optional meaning check. When the check cannot finish, the read returns with `meaning_check: "not run"`. Caller cancellation and server shutdown still stop the call.
- The meaning check can connect through another checked address for its endpoint when the first address fails, including when a local name resolves to both IPv4 and IPv6. It does not look the name up again to connect.
- Loading the meaning check's library for the first read now shares the check's time limit. An unfinished load is not cached, and the read continues with the pattern check alone.
- Setup and import switch to a complete replacement library at once. A read already loading the old copy can finish using it. A failed rebuild before that switch leaves the active library in place.
- Rebuilding a damaged library preserves imported texts only when their source can be identified and validated. If those texts are missing, ambiguous or invalid, setup refuses instead of replacing them with an empty list. The complete replacement is checked before publication.
- Setup and import retry each embedding batch once after a timeout or network failure. Each batch has its own time limit. If that retry fails for the same reason, the command suggests trying again later. Setup also warns when more than a quarter of its ordinary pages could not be read.
- Local replies now explain when a guard setting in `config.json` is held off because it has not been confirmed.
- The meaning check's example list has 430 examples, up from 424. One example that had marked a test page's own sentence is rewritten on another subject, and six rewritten examples replace six that were held back at 1.2.0. On a new blind set the old and new lists marked the same number of comments. Run `tiresias guard setup` again to rebuild your library from the new list.

Timestamp proofs:

- Each timestamp calendar is asked until its own reply with a Bitcoin report is recorded. A report elsewhere in the proof no longer counts as that calendar's answer. The 14 day retry window still applies to batches with a Bitcoin report; the report is still not checked against Bitcoin here.
- Concurrent upgrades merge their proofs and recorded answers under the batch lock, so one save does not replace another copy's additions. Invalid or oversized additions are refused before saving. A held lock is reported as a skipped batch.

From the outside review of this release:

CodeRabbit reviewed the release pull request and raised 34 findings. Codex checked each one against the code and found 33 real and one partly real. Twenty one were answered before the release: three in the documents, three in tests, and the rest below. Thirteen wait for the next release. CodeRabbit then reviewed those answers and raised sixteen more, which Codex also found real (one partly). One was fixed, five were answered in the documents, and ten wait. All of them are listed in `docs/v1.2/findings.md` with the limits that remain.

- A store path containing `..` (for example `TIRESIAS_HOME=/a/b/../store`) no longer makes a command hang while it creates the store folder.
- A site that asks for an enormous Crawl-delay no longer leaves a spacing record that Tiresias then treats as damaged. The wait is held to the latest date that can be stored, and the request is refused as for any wait over 30 seconds.
- A section read of a page with very large flag lists no longer comes back a few characters per page. When the diagnostics would leave less than 1 KiB for text, section and tab replies leave out the page's `flag_details` and name it in `dropped_for_size`. Flag codes, `flags_dropped` and counts stay. A translation can still add its own details, and a later reduction of the whole reply can replace the list in `dropped_for_size`.
- A request lease whose cleanup fails (a close, a read or a removal the disk refuses) is kept and tried again by this copy instead of being left behind. A spacing lock that cannot be released is tried again the same way, and the failure is still reported to the caller.
- Local reads that start together share one load of the meaning check's library instead of each loading its own copy. Each read keeps its own time limit and cancellation, and the shared load stops only when every read waiting for it has given up.
- A setup or import that fails before the new library is switched in tries to remove the files it wrote. Files can remain if `meta.json` cannot be read or the cleanup itself fails. A first setup that was interrupted can be run again. When `meta.json` is missing and a library generation has attack records with no imported file beside them, setup refuses and changes nothing. Setup checks that the file is there. It does not check that the file still holds every text the attack records were made from, so an imported file that was emptied is taken at its word.
- When a change has been made but the disk cannot confirm it was saved, setup, import, settings changes and confirmations try to finish their remaining records and then fail with a message that the change took effect. Do not repeat the command; check the disk first. A later write can still fail, and its own error then replaces that message, so after any error from these commands check what changed before running one again. The old library files are kept when the library's own final save could not be confirmed.
- When the disk cannot confirm the rename, `profile remove` tries to give the folder its name back before anything is deleted. If that fails or the name has been taken, the folder stays whole in a hidden folder named in the error. Run profile removals one at a time, and move that folder back before running `profile remove` again for any profile: another removal clears hidden leftovers and can delete it, including one running at the same moment.
- When a handoff ticket is put back after an unsolved resume and the disk cannot confirm it, Tiresias tries to take the ticket back and keeps its claim for the usual later recovery. If taking it back also fails, the command stops with an error naming both files. Stop retrying that ticket until the extra file is removed; the code does not block every retry.

Limits that remain from that review. Most need a second storage failure, or a second process at the wrong moment, on top of a first failure. A failed settings write alone can cause the second one:

- If the disk cannot confirm a new library and saving the setup's setting then also fails, the new library is in use with the old setting. Run `tiresias guard setup` again once the disk is healthy.
- If a confirmation is recorded and writing `config.json` then fails, the confirmation stays recorded with the old settings and no history entry is written.
- If another copy claims a handoff ticket while this copy is failing to save its return, the ticket can come back after it was solved. If taking a ticket back fails, a retry can claim the extra copy.
- Cleaning up after a failed library write is best effort. If `meta.json` cannot be read at that moment, nothing is removed.
- Copies in separate containers that share one store cannot tell each other's processes apart, because each container numbers its processes separately. One can take the other for a stopped copy and clear a lock it still holds, so a wait may not be shared between them, and work that must not overlap, such as a signing key rotation, can be cut into. Use one container per store at a time. `docs/docker.md` says how.

Keeping records:

- Permission and evidence records now ask the operating system to save their bytes and the folder entries that name them. This includes settings, keys, slip uses and revocations, history, receipts, snapshots and proof exports. Bulk slip retirement records revocations before deleting use records. These checks do not prove survival of real power loss.
- Appending to a log retries creation if another process deletes the existing file between the two opens, for at most three attempts. A concurrent cleanup no longer causes that case to fail at once.

Internal test and lab repairs include time limits, records separated by build, corrected scoring of time answers and refusal before forbidden lab calls; worker-cap and deadline checks no longer depend on machine speed. Real power loss, physical I/O failures and process suspension have not been verified.

## v1.2.0 (2026-11-19)

Local model mode. A model that runs on your own computer has little working memory, and the full server's 18 tools use about 4,000 tokens of it before the first question. `tiresias mcp --local` is one tool and the same reply with parts left out. In our tests a 9B model with 4,096 tokens of context answered 6 of 6 page questions right through it, against 0 of 6 through the full server. Three reader faults found on the way are fixed for everyone: Wikipedia articles and several other sites had been reading as empty pages.

For local models:

- `tiresias mcp --local [--local-budget n]` starts a server with one tool, `read`. Its instructions and tool list take about 200 tokens, against about 4,000. A reply is the usual envelope without the receipts list, flags, links, forms and metadata. Receipts are still written to your store. Page text is held to your budget: 6,000 characters by default, from 1,000 to 20,000.
- `tiresias read <address> --local` prints exactly what a local model is given.
- Text that looks written to steer an AI is handled before the model sees it. One sign puts a fixed warning on the passage. Two signs, or chat markers on their own, replace the passage with a fixed sentence saying text was withheld. This is best effort, and SECURITY.md says so with the test numbers.
- New and optional: the meaning check. `tiresias guard setup` connects your own embedding model. Each passage a local read is about to show is compared with a library of known planted instructions and with ordinary page text, and a close match counts as one more sign. It is off until you set it up. Page text goes only to the address you give. When your model is not running, the read still works and says `"meaning_check": "not run"`. In our tests it marked 13 of 24 planted comments in a first blind set, and 5 of 24 in a second set written to use different tricks, at about 1 false alarm per 100 ordinary passages. On one more blind set, written for this release, the list that ships marked 10 of 24 planted comments and none of 24 honest ones. `guard show`, `guard check`, `guard import` and `guard off` manage it.
- New: who wrote each passage. On a page where Tiresias finds text written by visitors (comments, reviews, answers, forum posts), each passage of a local reply carries `written_by`: the site, or a visitor to the site. Tiresias reads this from the page's own markup. It is a fact and not a warning, and nothing is withheld because of it. In lab tests with four local models it cut the planted comments a model followed from 33 to 11 of 288 tries. It is on by default, and `tiresias settings set written_by off` turns it off.
- When a plain read finds an empty JavaScript shell and your `rendering` setting is `ask`, a local read renders the page in the same call.

Reading pages, for everyone:

- Every English Wikipedia article had read as an empty page, and every revisit to one failed. Both are fixed.
- A page whose content sits inside an element named after its menu, sidebar or footer no longer reads as empty (vuejs.org, usa.gov, substack.com, kayak.com). The rule was rewritten after a fresh review: such an element is now judged on its own text. On 94 more real pages, 90 read the same and 4 gained text that had been dropped.
- A short complete page with a script (example.com), or a page that is a list of links, is no longer called JavaScript-only.
- The first page of a visit is faster. It no longer waits the default 1 second after the robots.txt request it was checked against. Measured on five real sites: 0.26 to 0.56 seconds, against 1.35 to 1.67 before. Every other pair of requests to a site is still at least a second apart, and a site's Crawl-delay or Retry-After is obeyed as before.
- The full server's flags use the same patterns as local mode's check, so a reworded instruction aimed at an AI is flagged in the default reply too. Nothing is withheld in the default reply.

Fixes from CodeRabbit's Deep Scan (three findings, all low):

- A robots.txt larger than 512 KB is no longer cut short and parsed. The site is taken to say no.
- Control characters in anything the command line prints are shown as visible text, so page text cannot send escape codes to your terminal.
- When a timestamp calendar reports a Bitcoin block, the text says it is that calendar's report, and the other listed calendars are still asked for 14 days.

Testing and releases:

- Local mode was tested with six local models on real pages, and the planted comment tests ran on four. The method, the numbers and the scripts to run them again are in `docs/LOCAL-MODELS.md`, `docs/v1.2/findings.md` and `scripts/v12-lab/`.
- The meaning check's example list is kept as two lists: `data/` is released and `data-next/` is the working list. A release ships only when the two are the same.
- Cached pages are read again once (`PARSER_VERSION` 20).

## v1.1.1 (2026-11-11)

Five fixes, found by CodeRabbit's first review of v1.1.0 and by the review of the fixes. Three are cases where Tiresias refused more than it needed to: they erred on the safe side, and none let a page, a site or an agent do anything. The fourth closes a gap in the same check. The fifth corrects where one unusual form is sent.

- With `get_form_actions=slip`, a Tiresias that had run long enough to see more than 4,096 GET form addresses asked for a slip on every read until it was restarted. It now keeps guarding the addresses it has seen and leaves other reads alone. After many thousands more, an unrelated address can now and then need a slip too. A private call that sees more than 4,096 of its own still needs a slip for every GET until that call ends.
- Rendering works on pages with many forms. A page with more than 20 forms used to have every script and data request refused. Tiresias now checks up to 1,000 forms, in the HTML and in the live page, and a script's request that matches one of their GET addresses is still refused. Past 1,000 forms and buttons with an address of their own, past 65,536 characters of addresses, or when an address cannot be checked safely, every request is refused as before. Reads still list 20 forms.
- A form that points at `javascript:` or `mailto:` no longer makes rendering refuse the page's scripts. A form with an unknown method now counts as a GET form in this check, as it does in browsers.
- Rendering now also refuses a script's request to the address a button can send its form to (`formaction`). Before, only the form's own address was checked, so a page's script could request the button's address. A NUL character inside a form address, which a browser reads differently from Tiresias, now makes the check refuse every request.
- A form whose address is written as blank space now goes where a browser would send it on a page that sets a base address: to that base address, not to the page. Before, the listing, the preview and the send all named the page. A slip was needed either way, and a preview made before this fix cannot be used to send. Cached pages are read again once.

## v1.1.0 (2026-11-10)

The security deep dive. Every promise in SECURITY.md was attacked end to end, the way a hostile page or a fooled agent would, and each finding was fixed with a test or written down as a known limit in SECURITY.md.

For owners:

- Four new settings, shown in `tiresias settings`. `get_form_actions` is `read` by default; `slip` makes reading an address that matches a known GET form action need a `submit_form` slip. `private_spacing` is `shared` by default, so private calls and previews now wait their turn across processes and write only the site's origin and times; `none` turns that off after confirmation. `hook_secrets` is `hidden` by default, so your scanner and translator hooks no longer receive Tiresias's own secret variables; `inherit` restores the old behavior after confirmation. `text_views` is `marked` by default, so `--text` views and the default `log` and `needs` output mark where web text begins; `wrapped` wraps it the way JSON output does.
- `tiresias keys rotate` gives you a new signing key while the old one stays in the directory for 7 days (`--overlap` 0 to 30). `--finish` ends the overlap early. `--slips` makes a new slip key and revokes every slip.
- SECURITY.md states the form promise as the code keeps it: no form is sent without your permission slip, and recognizing sign-in, payment and purchase forms is best-effort in 13 languages.

Forms:

- Purchase forms without card fields ("Pay now", checkout) and sign-in forms without a password field are now recognized and refused. Recognition is by word lists in English, Spanish, French, German, Portuguese, Italian, Dutch, Russian, Chinese, Japanese, Korean, Arabic and Hindi.
- A slip is checked again right before the form is sent. One that expired or was revoked while the submit waited is not used.
- A rendered page's scripts may not request an address that matches a GET form action on that page.

The site's rules:

- A robots.txt redirect to another site is followed only to that site's own `/robots.txt`. Anything else counts as the site saying no.
- Retry-After on a redirect is obeyed before the redirect is followed, for pages, robots.txt and rendered requests.
- A Crawl-delay longer than 30 seconds is no longer shortened to 30: Tiresias declines the read instead of waiting less than the site asked. When robots groups merge, the longest delay applies.
- An active Retry-After wait is not forgotten however large the cooldown log grows. If the wait cannot be read, Tiresias does not send.

Web text stays data:

- Machine translations are scanned by the injection shield. Flags stay with the reply, with snippets inside `untrusted_content`, and survive a translation dropped for size.
- A bookmark name chosen by an agent appears inside `untrusted_content` in `watch` replies, not beside Tiresias's own fields.
- Text an agent supplies to `resume` over MCP is recorded as provided by the agent, not by a person.

Secrets, files and limits:

- The Google Web Risk request gets the same private-address and port checks as every other request.
- The PDF child process may no longer start worker threads.
- Calendar files are always read in a worker thread with a time budget, whatever their size.
- A secret the site echoes back is looked for in the full text of an Office answer or a PDF title before anything is shortened.
- A page whose outline would take too long to build ends as `page_too_complex` instead of stalling other calls.
- Requests waiting during a render keep only a bounded set of header fields in memory.
- History and receipt scans stop on cancellation or at a 60 second deadline.

Testing and releases:

- An attack lab of hostile pages runs in the test suite, so every attack tried in this review stays tested.
- The fuzzer (`scripts/fuzz.mjs`, opt-in) gained two targets that drive the real MCP server and the form flow with malformed input.
- Releases are built by GitHub Actions and staged on npm through trusted publishing, with provenance and a software bill of materials. A person approves each staged version before anyone can install it, and no npm token is stored anywhere.

## v1.0.1 (2026-11-01)

- Cancelling a read while it waits its turn no longer adds extra delays to later requests.
- An unexpected robots.txt “not modified” response is retried once; browsing stops if it answers “not modified” again without providing rules.
- Malformed Retry-After headers keep the normal fallback cooldown.
- Relative HTML links follow the page's first base URL; receipts still name the page that was read.
- Rendered text with many lines stays readable when its final lines are visible. Incomplete geometry is reported as a partial inspection.
- Emoji and other Unicode characters remain intact when text is split into blocks.
- Large plain-format reads report how much text was omitted.
- Cached pages honor the current rendering setting and each read's rendering request.
- Markdown alternatives keep the original URL's query parameters.
- Office text is withheld with its receipts when the reply cannot fit both.
- Known archive signatures keep their archive warning even when the filename claims to be an Office document or application.
- Concurrent page saves cannot exceed the snapshot cap or push out earlier evidence.
- Replacing site restrictions no longer breaks unrelated browsing while confirmed restrictions are retained.
- Active calls keep their starting settings, including their scanner and translator hooks.
- Listing settings in private mode creates nothing and leaves folder permissions alone.
- Resuming a handoff works when an unrelated storage limit is invalid.
- History keeps questions up to 1,000 characters, marks longer cuts, and keeps questions that differ after character 500 separate in the needs report.

## v1.0.0 (2026-11-01)

The first public release. Tiresias is a browser for AI agents with no screen: your agent calls it over MCP (or you run it from the command line), it reads a page into a short outline with numbered links, answers questions with exact quotes and receipts, and says honestly who is calling. It obeys robots.txt and every request to wait, stops at a CAPTCHA, a bot check or a login and hands the page to you, and runs on your machine under your keys, with no account and no telemetry. macOS and Linux; Windows is not supported yet.

What the versions before it built, in one place:

- **Reading (v0.1, v0.5.1).** Outline first, then one section or the best quoted passages, in pages that fit a context window; markdown asked for first, `llms.txt` and `llms-full.txt` used, MCP servers, API specs and feeds reported. Every quote has a receipt. Page content always sits inside `untrusted_content`; hidden text, invisible characters and instructions aimed at an AI are flagged.
- **Honest by default (v0.1, v0.2).** A plain user agent, robots.txt, Crawl-delay and Retry-After on every request, one second between requests to a site, and optional Web Bot Auth signing of every request with your own key. Raibit's own copy is verified by Cloudflare (2026-11-01).
- **Memory (v0.3).** What changed since the last visit, a cache shared by every agent on the machine, bookmarks and a watchlist, a needs report, a hand-off ticket to resume a read after a person clears a wall, and a phishing check before every fetch (optionally Google Web Risk with your own key).
- **Permission (v0.4).** Profiles, and forms sent only with a permission slip you grant at a terminal; login, password, CAPTCHA and payment forms are never sent.
- **Files (v0.5, v0.6).** A file is named by its first bytes and comes back as a warning with its fingerprint, never run; zip listings, Office text and calendar invites are read in memory; your own virus checker can be plugged in. Tabs, a downloads shelf, per-site settings and a settings page.
- **JavaScript pages and languages (v0.7).** Rendering in the Google Chrome you already have, off until you allow it, with every request the page makes fetched under Tiresias's rules; walls and hidden text judged by what the browser shows; the language of every read; your own translator.
- **Proof (v0.8).** Signed snapshots of exactly what a read received, and free Bitcoin timestamps (OpenTimestamps) that prove a receipt existed then and was not edited.
- **Hardening (v0.9, v0.9.1).** Risky settings take an all-caps confirmation phrase and are logged; a security audit, a fuzz script, a memory ceiling for the MCP server and an optional Docker box; then every deferred finding from the reviews closed, so v1.0 ships with no known bug.

In this release: the docs were rewritten for a first-time reader (README, QUICKSTART, SECURITY.md, and a new docs/DEMO.md with real output), the install is `npm install -g @raibitsi/tiresias`, two failures seen only on Linux were fixed (the anchor's receipt cursor after a file is written again under the same inode; a test whose waits ended during a slow run), and two refusal texts no longer say "v0.x". The key directory signing guidance now covers live signing, which Cloudflare asks for.

**Upgrading from v0.8:** if you had turned on saving, rendering or anchoring, each is held off after the upgrade until you confirm it once, with whichever of these apply:

```
tiresias settings confirm saving --confirm "YES, TURN ON SAVING"
tiresias settings confirm rendering --confirm "YES, TURN ON RENDERING"
tiresias settings confirm anchoring --confirm "YES, TURN ON ANCHORING"
```

(`rendering` at `auto` takes `"YES, TURN ON AUTOMATIC RENDERING"`.) The first reply after the upgrade lists what is waiting, `tiresias mcp` prints it on standard error at start, and `tiresias settings` shows it. Upgrading from v0.9.x needs nothing.

## v0.9.1 (2026-10-31)

The pre-v1.0 sweep. Every MEDIUM and LOW finding deferred from v0.7.0, v0.8.0 and v0.9.0 (67 in all) was closed: 64 fixed, each with a test that fails without the fix, and 3 designed away (the behavior decided and written down). Two of them were decided by Travis: on a rendered page, text with `pointer-events: none` that cannot be measured for clipping now makes the inspection partial so the HTML checks also run; and any background image or gradient counts as covering the text under it (it can flag text under a see-through decorative layer, but never shows hidden text). Google Web Risk lookups stay exempt from site spacing (they are calls to Google, not site visits). Codex wrote the fixes and Claude reviewed each one; then Codex reviewed the whole sweep until a round came back clean. The full list is in SPEC.md, section 10, v0.9.1.

What you may notice:

- **`tiresias mcp` now tells you on standard error when a setting is held back.** If config.json turns on a risky setting that has not been confirmed (the usual case after upgrading from v0.8 with saving, rendering or anchoring on), the server prints one line at start with the exact `tiresias settings confirm ... --confirm '...'` command for each. Your AI app usually keeps that in its MCP server log.
- **Rendered pages:** walls and hidden text are judged more exactly (text in `display: contents` wrappers, dark-scheme pages, `color()` and `oklch()` colours, `xmp` and `textarea` text, page elements named like browser built-ins, CAPTCHA and password boxes past the first 2,000 candidates). A failed render keeps the last good rendered copy; an explicit `render` renders again unless a rendered copy is still fresh by the site's own caching rules (`fresh: true` always renders again); cached rendered replies keep their walls and hidden-text codes; a redirected script or style is handed to Chrome as a redirect; a large fixed layer above the text gets its own overlay note.
- **Save page and receipts:** a snapshot is never written that `saved verify` would refuse; quotes containing NUL and pages with odd characters verify; Office receipts name their snapshot; `clear` counts what it really removed. A failed `saved verify` or `receipts verify` now prints `status: "error"` with `reason: "verification_failed"` on standard error (exit codes unchanged).
- **Anchoring:** a bad answer from one calendar can no longer spoil a batch another calendar served well; calendars' Retry-After is honored; very large stores keep every batch searchable and resume long scans; `receipts prove --out` cleans up after itself on failure.
- **Confirmations:** every reply path carries the settings notice; a 24-hour notice is never cut short; always-allowed ports and the default spacing no longer ask for a phrase; `scanner off` and `translator off` work while `sites` is broken; suggested commands put `--confirm` in the right place.
- **Reading:** markdown code keeps its indentation; very deep pages and lists stay within the time budget; an unsolicited "not modified" answer is never served from an older parse; a JavaScript-only page read without rendering says so; `resume` keeps `render` and `translate`; a cancelled read writes nothing; `history --text` and `receipts --text` start with a count line. The parser version is 14, so a page cached by the older reader is parsed again once.
- **pdf.js's native canvas add-on** that an `npm install -g` puts on disk stays unbundled on purpose (it is never loaded; bundling would tie outside security fixes to Tiresias releases). README says so.

## v0.9.0 (2026-10-31)

Risky settings need confirmation (W-32). Turning a risky setting on or looser (`saving`, `rendering`, `translator`, `scanner` with `--send-file`, `anchoring`, `anchor_calendars`, `safe_browsing` off, and per site more `ports`, lower `spacing_seconds`, `never_visit` or `hand_off` off) takes an exact all-caps phrase naming it, passed as `--confirm` (for example `--confirm "YES, TURN ON SAVING"`); a wrong or missing phrase changes nothing and prints the phrase. Turning things off or stricter never asks. Each change is recorded in history and the daily log with who made it (a terminal or not, best effort), and CLI and MCP replies carry `settings_notice` for 24 hours. A hand edit of `config.json` that loosens is not in force until confirmed (`tiresias settings confirm`); the last confirmed state lives in `confirmations.json`, and no record means the safe defaults (an owner upgrading from v0.8 with a risky setting on confirms it once). `TIRESIAS_RENDERING`, `TIRESIAS_SAFE_BROWSING=0` and `TIRESIAS_ALLOW_PORTS` loosen only with their phrase in `TIRESIAS_CONFIRM`. `tiresias settings confirmations off|on` (each with its own phrase) stops or resumes the asking; `tiresias settings` shows the state. MCP still cannot read or change any setting. It stops accidents and casual page-text tricks, not a fully fooled agent; the log makes that visible. Full record: `docs/v0.9/confirm.md`.

**Upgrading from v0.8:** if you had turned on saving, rendering or anchoring, each is held off after the upgrade until you confirm it once. Run whichever apply:

```
tiresias settings confirm saving --confirm "YES, TURN ON SAVING"
tiresias settings confirm rendering --confirm "YES, TURN ON RENDERING"
tiresias settings confirm anchoring --confirm "YES, TURN ON ANCHORING"
```

(If you had `rendering` at `auto`, its phrase is `"YES, TURN ON AUTOMATIC RENDERING"`.) Until then the first reply after the upgrade, CLI or MCP, lists each held-off setting with its exact command, and `tiresias settings` shows what is waiting. If you use Tiresias only through an AI app, run `tiresias settings` once at a terminal after upgrading, since the notice reaches you only if the agent passes it on.

Hardening audit of the whole codebase as it will be published. A `SECURITY.md` threat model; SPDX license headers; `npm audit` fixes under the MCP SDK; an opt-in fuzz script (`npm run fuzz`). Fixed, each with a test: a `Content-Encoding` Tiresias does not decode now fails the request (a compressed robots.txt used to read as "no rules"); a robots.txt that is not text, any 2xx answer, a 206, and rules that write `*` or `$` as `%2A` / `%24` are all honored (unreadable means the site says no); the daily log is bounded; CLI `receipts` and `history` put their records inside `untrusted_content`, as MCP does; one MCP server runs at most 8 tool calls, 4 parser workers and 2 renders at once, with fixed-text refusals past their queues; the MCP message boundary caps arguments (1,000 elements, 8 MB) and open requests (64), pauses reading while output backs up, and never repeats a caller's text outside the envelope; bad dates get fixed texts; the in-process cooldown list is bounded (at most 10,000 waits by name, the rest in a fixed 8 MiB keyed store that never forgets or shortens a wait). README and SECURITY.md wording that overclaimed was corrected. Full record: `docs/v0.9/hardening.md`.

The MCP client is trusted, the server has a memory ceiling, and Docker is optional (W-33). The AI app that starts `tiresias mcp` is now trusted not to flood its own server (SECURITY.md says so; every limit stays). `tiresias mcp` runs the server under its own memory ceiling, `TIRESIAS_MEMORY_MB` (default 1024 MB, `off` to skip): at the ceiling it stops with a clear line on standard error and a "Server stopped" line in the daily log, and the app can start it again. A `Dockerfile` (official Node 22 slim image pinned by digest, non-root, rendering off) and `docs/docker.md` give advanced owners a hard box with memory, CPU and process limits and a read-only file system; same commands, same store. v1.0 will support macOS and Linux; Windows is not yet supported. Full record: `docs/v0.9/client-trust.md`.

A site's echo of a secret is withheld, not masked. When the answer to a sent form repeats a hidden value or a cookie the site set for that call (6 characters or more), Tiresias now withholds the whole answer (`form.reason: "secret_withheld"`, the HTTP status and size only) instead of masking it as `[hidden value]`. The answer is checked once as received, with HTML, percent and JSON escapes decoded and case, quotes and spaces ignored, and again before anything from it is recorded. `counts.receipts_withheld` is gone. Best effort, stated in SECURITY.md: an echo in an encoding Tiresias does not decode is not caught.

Private launch rehearsal: a newcomer's first hour, end to end (an npm tarball installed into a temporary prefix, a fresh home, the README followed literally, MCP through Claude Code and a small client, rendering, saving, anchoring against a local calendar, slips and forms, the upgrade from a v0.8 store, and the unhappy paths). Fixed what tripped them up: a label Tiresias makes, `(top of page)` and `(structured data)`, is no longer quoted in a receipt as if the page said it; `receipts --url https://example.com` finds what was recorded as `https://example.com/`; an older Node, a mistyped option, an address with no `https://`, a store folder that cannot be written and being offline each get a plain message saying what to do (the store one used to say "internal error"); `--text` prints a page read's receipt count instead of every receipt as JSON, and says so when a listing is empty; hints that name a risky setting now carry its phrase; `--help` starts with the first command to try. The README's Claude Code line uses `--scope user`, and states that an npm install puts pdf.js's optional native add-on on disk, where the PDF child's permission model keeps it from loading. New `docs/QUICKSTART.md` (shipped in the package). The recurring render flake under full-suite load (the first render of a test file starting Chrome cold under a shortened limit) is fixed in the tests. The parser version is 13, so a page cached by the older reader is parsed again. Full record: `docs/v0.9/rehearsal.md`.

## v0.8.0 (2026-10-31)

Save page (W-28) and tamper-proof receipts (W-08). With the owner's new `saving` setting at `ask` (default `off`; owner only, never through MCP or an environment variable), `read --save` and the MCP read's `save` keep a snapshot in the profile's `saved/` folder: the bytes the read received (after transfer framing and Content-Encoding, before charset decoding) and, for a rendered read, the rendered HTML, with a `manifest.json` signed by the profile's slip key. The snapshot's id is the SHA-256 of the manifest's facts; every receipt of that read carries it as `snapshot`. `tiresias saved` lists, shows, verifies (re-hash, signature, and each receipt's quote found in the saved bytes by the same reader steps) and deletes snapshots. A save always fetches; private mode, `no-store` pages, walls and errors save nothing; a file warning saves only its fingerprint. Caps: `max_saved_mb` (100) and 1,000 snapshots, a save over them is refused, never evicting; `keep_saved_days` (90) through `clear` and the daily trim. Full record: `docs/v0.8/save.md`. And with the owner's new `anchoring` setting `on` (default `off`; owner only, never through MCP or an environment variable), `tiresias anchor` timestamps the fingerprints of new receipt records and saved snapshots through OpenTimestamps (free, Bitcoin-backed, no wallet or account): one Merkle tree per batch over salted leaves in a random order, and only its root sent to the calendars (`anchor_calendars`, default the four public ones), through Tiresias's own fetcher. `anchor status`, `anchor upgrade`; `tiresias receipts` shows each record's `record_fingerprint` (a file warning keeps its own `fingerprint`, the file's SHA-256); `receipts prove <id> [--out]` exports the record, salt, Merkle path and a standard `.ots` file; `receipts verify <bundle>` checks it offline and names the step that needs a Bitcoin block header. The OpenTimestamps format is implemented in `src/ots.ts` (no new package). Private mode is never anchored; each profile anchors separately; anchoring is never on the read path. Full record: `docs/v0.8/anchor.md`. At integration the receipts listing's new field was named `record_fingerprint`, so a file-warning record keeps its own `fingerprint`. Integration review also closed five private-mode gaps, three of them older than v0.8: a private session (`--private` or `TIRESIAS_PRIVATE=1`) now refuses `receipts prove --out`, `clear` (except `--dry-run`), `log --to`, `keys init` and `keys sign-directory --out`, and `tiresias mcp --private` now serves a private session (the flag used to be ignored). 16 MEDIUM and LOW findings are deferred to the compute-day sweep (docs/SPEC.md section 10).

## v0.7.0 (2026-10-31)

JavaScript-only pages (W-10), translate (W-26), and walls and hidden text revisited with rendering (N-02, N-05). Optional rendering in the Google Chrome already installed, driven over a pipe with no new package, off by default and turned on only by the owner (`rendering` off|ask|auto); every request the page makes goes through Tiresias's own rules, under caps on time, requests and bytes. On a rendered page the browser decides walls and hidden text. Every read reports its language (13 languages, no dependency), the shield matches phrases aimed at an AI in all 13, and an optional owner-set translation hook (`tiresias translator`) answers `read` with `translate`. Every request is now counted and capped by the bytes its connection receives, for plain reads too. Built as three tracks, reviewed by Codex, then together; deferred MEDIUM and LOW findings are listed in SPEC.md, section 10, v0.7.0.

## v0.6.1 (2026-10-30)

The compute-day sweep: the 10 MEDIUM and LOW findings deferred from v0.6.0, each fixed with a test (written by Codex, reviewed by Claude). Office parts with repeated or out-of-order containers are refused; long Office lines page in bounded blocks and the whole reply stays in its limit; receipts from a file a person saved keep their source; resume honors section and question for a saved Office file; Office answers to a sent form withhold receipts touched by hidden values before anything is logged; tabs honor current site settings for cached copies; the downloads shelf keeps the macros flag; `tiresias settings` lists `TIRESIAS_MAX_INSPECT_BYTES`. See SPEC.md, "Deferred to compute-day sweep".

## v0.6.0 (2026-10-26)

Inside files, plus browser basics. Zip listing without unpacking, Office text without macros (with receipts, section paging and question search), and calendar events from `.ics` files; tabs and back/forward (W-24), the downloads shelf (W-27), site settings per host (W-25), the `tiresias settings` command (W-29) and a fast first read with the door checks in the background (W-30). Closes W-24, W-25, W-27, W-29, W-30 and the "Not in v0.5" items of section 4.4.

## v0.5.0 (2026-10-20)

Released: dangerous files (W-20) and the owner's own scanner (W-21), built to the coordinator's scope in section 4.4, after Codex round 68, the final, severity-rated round, found nothing HIGH (`reviews/2026-10-20-codex-round-68.md`: 0 high, 1 medium, 1 low). The entries below are the work log kept while v0.5 was built.

## v0.4.0 (2026-10-18)

Released: profiles (W-18), permission slips (W-05) and permission-gated forms (W-04), after Codex round 57 found nothing blocking. The entries below are the work log kept while v0.4 was built.

## v0.3.0 (2026-10-17)

Released: needs report (W-12), diffs (W-02), bookmarks and watchlist (W-16), handoff and resume (W-06), shared cache (W-03), Safe Browsing (W-19), after Codex round 45 found nothing blocking. The entries below are the work log kept while v0.3 was built.

## v0.2.0 (2026-10-17)

Released: signing (N-07), the daily log (W-13), private mode (W-14), storage limits (W-15) and PDFs (W-17), merged to main after Codex round 35 found nothing. **W-09:** submitted to Cloudflare's Bots and Agents Directory (BotBase) on 2026-10-17 as Tiresias, operator Raibit, Direct, category Agent, content use immediate, Web Bot Auth with the raibit.ai key directory. Status: waiting for review. The entries below are the work log kept while v0.2 was built.

## v0.1.8 (2026-10-16)

Software release. Closes the six non-blocking items from Codex review round 8 (`reviews/2026-10-16-codex-round-8.md`: no blocking findings, ready for a private push).

## v0.1.7 (2026-10-16)

Software release. Fixes Codex review round 7 (`reviews/2026-10-16-codex-round-7.md`: three blocking, two non-blocking).

## v0.1.6 (2026-10-16)

Software release. Fixes Codex review round 6 (`reviews/2026-10-16-codex-round-6.md`: round 5 verified fixed; four blocking items from a whole-repo pass, one small regression).

## v0.1.5 (2026-10-16)

Software release. Fixes Codex review round 5 (`reviews/2026-10-16-codex-round-5.md`: three blocking items in rotation, two small).

## v0.1.4 (2026-10-16)

Software release. Fixes Codex review round 4 (`reviews/2026-10-16-codex-round-4.md`: one blocking item, B1, plus small ones). Numbers: A = round-3 item status, B-1 and B-2 = new in round 4.

## v0.1.3 (2026-10-16)

Software release. Fixes Codex review round 3 (`reviews/2026-10-16-codex-round-3.md`: no High; B1 to B5 new, plus residual partials).

## v0.1.2 (2026-10-16)

Software release. Fixes Codex review round 2 (`reviews/2026-10-16-codex-round-2.md`: 13 fixed, 13 partial, 13 new). Numbers below: P = round-1 finding that was partial, N = new finding in round 2.

## v0.1.1 (2026-10-16)

Software release. Spec stays at 0.5 apart from section 6.1. Fixes Codex review round 1 (`reviews/2026-10-16-codex-round-1.md`, 26 findings, verdict "not ready").

## v0.1.0 (2026-10-16)

Software release. Spec stays at 0.5.
