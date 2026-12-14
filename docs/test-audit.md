# Test audit

Kept by this repo's maintainers: after each feature or fix, and at least every 14 days while it changes. Newest first.

## 2026-12-13: an ex-guardian's own suggestions (K1301)

- **Covered, added** (`guardians.test.ts`, "stops an ex-guardian reading the suggestions they made"): a linked guardian reads their suggestion; after the link ends they read nothing by list, id, or where on themselves or the minor; the minor still reads it and a stranger never does. The older "decided request" test now expects the ex-guardian to read none of their suggestions.
- **Skipped:** GraphQL (the package isn't installed here).

## 2026-12-13: hideEndedLinks (K1296)

- **Covered, added:** with the option on, each side sees only active links, the guardian who ended one loses it too, a stranger sees nothing and a manager sees every link (`test/hide-ended.test.ts`). With it unset, both sides still see their ended link, and anything but true or false stops start-up (`guardians.test.ts`, the line about hideEndedLinks).
- **Checked by hand in review, not kept as tests:** where, sort, select, count, findByID, depth, joins and bulk writes over REST give nothing extra; default off matches the old behavior; the plugin's own reads still see ended links.
- **Skipped:** GraphQL (the package isn't installed here).
- **Known gap, not in this option:** an ex-guardian can still read their old suggestions in `guardian-requests`.

## 2026-12-13: 14-day check

Nothing in `src/` or `test/` changed since the last entry. The changes were the release and merge-bot workflows, `RELEASING.md`, `CLAUDE.md`, and a README section on what Guardians needs. Checked: `payload` is the only peer dependency, and `src/` imports no other `@extantape` package, as the README says. Gaps added: none.

## 2026-11-27: 0.2.0

186 tests, run twice for the version bump. No code or tests changed, so no tests were added. The changelog and README were checked against `src/` for the extra access query: it runs for every signed-in account in the users collection that isn't a manager, kids included.

Gaps skipped: no test counts that extra query; the tests cover who can and can't read a request. The other gaps are in the entries below and the changelog.

## 2026-11-27: the withdrawal event goes out once, and audience access needs an active link

186 tests, run twice (3 added, in `when onEvent throws, or a write fails partway`).

| Promise | Test |
| --- | --- |
| A failed link-end write sends no `suggestion-withdrawn`, with the suggestion withdrawn and the link still active; the retry ends the link and sends exactly one | `announces withdrawn suggestions once, only after the link is marked ended…` |
| `endLink` and `endComeOfAge` both reaching the link-end write for one link send one `suggestion-withdrawn` | `announces withdrawn suggestions once when endLink and endComeOfAge…` |
| A request saved after the link ended and both clean-up passes ran still lists the ex-guardian, who reads nothing, even with an active link to another kid; the kid and a still-linked guardian read it | `never lets a request saved as the link ends give the ex-guardian access…` |

On ec8f1ce all three fail: the event went out before the write (once for the failed call, again on retry, twice in the race), and the held request stayed readable by the ex-guardian.

Gaps skipped: the active-link read inside access failing (it refuses audience access and logs; a stand-in failure would need to tell that read from the request read), and the process stopping between the link-end write and the event (the README states the event can be missed).

## 2026-11-27: ending a link takes away access to the kid's requests first

183 tests, run twice (2 added, in `when onEvent throws, or a write fails partway`).

| Promise | Test |
| --- | --- |
| A requests write that fails once during `endComeOfAge` leaves no ex-guardian reading the kid's request: the next run ends the link, the guardian reads nothing, the kid still does | `never leaves an ex-guardian reading … as a link comes of age` |
| The same for `endLink`: the failed call throws, calling it again ends the link, and the guardian reads nothing | `never leaves an ex-guardian reading … as the link is ended` |

On 131c1af both fail: the link was already ended, so the next run ended nothing and a second `endLink` answered `notFound`, with the guardian still reading.

Gaps skipped: the second, quiet clean-up failing after a request was made while the link was ending (a race on top of an outage; it's logged), and a notifier or `onEvent` that never returns (the README tells sites to give theirs a timeout).

## 2026-11-27: a failed event is passed over, like a notice

181 tests, run twice (6 added, in `when onEvent throws`, since renamed `when onEvent throws, or a write fails partway`; 1 changed).

| Promise | Test |
| --- | --- |
| `useLinkCode` with `onEvent` throwing makes the link, in a host transaction (A and B saved) and outside one, and tells both sides and the minor's other guardian | `makes a link by code, and tells both sides…` |
| `endLink` the same: the link ends, its suggestions are withdrawn, the other side is told, and the log has the event's type and error name only, with no ids or message | `ends a link, withdraws its suggestions…` |
| `suggest`, `declineSuggestion`, `reopenSuggestion`, `withdrawSuggestion` and `requestApproval` keep their writes and send their notices (every guardian for a request), in a host transaction and outside one | `keeps suggestions and requests…` |
| Deleting a guardian (in a host transaction) or a kid (outside one) goes through with both delete events throwing; links end with `account-deleted`, the suggestion is withdrawn, the other side is told | `deletes a kid’s or a guardian’s account…` |
| `decideApproval` and `approveSuggestion` keep the decision and the applied change, and send their notices | `keeps an approval and a suggestion’s approval…` |
| `endComeOfAge` ends every link when one link's event throws, and still records the next link's event; one link's failed write leaves only that link for the next run | `ends every link that came of age…` |
| A delete that fails partway leaves the account, link, suggestion and audience as they were | `keeps the account and its links when the delete fails partway…` (changed: a failed requests write stands in for the throwing `onEvent`, which no longer fails a delete) |

On 8d65002 the 6 new tests fail; the changed test passes there too. Mutation check in place: rethrowing in `endComeOfAge`'s per-link catch fails the come-of-age test.

Kept blocking on purpose: an approval's `apply`, the change itself, so the request stays pending if it fails. A lost transaction still throws `TransactionLost`; the functions whose writes don't join a transaction give `onEvent` and the notifier a request without one, so it can't throw after their writes are saved.

Gaps skipped: a notifier or `onEvent` writing a just-ended link with no session during a delete (MongoDB holds it until the transaction times out, about 87 seconds; Payload has no after-commit hook, so the README states it), a `TransactionLost` from `onEvent` inside an approval (the existing `throws when onEvent … catches its own failed read` covers it), and the SQL adapter.

## 2026-11-27: a failed notice is passed over, and a lost transaction fails the call

175 tests (9 added, in `when a notifier is down, or a site callback loses the transaction`; 1 changed).

| Promise | Test |
| --- | --- |
| A notifier that throws, or rolls back the request it was given, leaves a link made or ended by `useLinkCode` and `endLink`, in a host transaction (A and B saved) and outside one; the code stays used | `keeps a link made or ended by code when the notifier …` (2) |
| The same notifiers don't stop deleting an account with guardian links, on its own or in a host transaction; the links end with `account-deleted` | `deletes an account with guardian links when the notifier …` (2) |
| A notifier that throws leaves an approval's decision standing, in a host transaction and in the plugin's own | `keeps an approval’s decision when the notifier throws…` |
| A notifier that rolls back the decision's transaction and returns fails the call with `transactionLost`, nothing saved, in a host transaction and in the plugin's own | `fails an approval, with nothing saved…` |
| `actingFor` catching its own failed read, on the request or a copy, throws for `viaGuardian`, a record write and `createLinkCode`, even past a site that catches refusals | `throws when actingFor catches its own failed read` |
| `access.manage` doing the same, on its copy of the request, throws for staff `endLink`, `setKidLimit` and a collection read | `throws when access.manage catches its own failed read…` |
| `onEvent` and an approval's `apply` doing the same throw, and the request stays pending | `throws when onEvent or an approval’s apply catches…` |
| Deleting an account while the notifier rolls back what it was given goes through | `doesn’t report a decision as made…` (changed: it expected the delete to fail) |

On 7018c78 the 9 new tests and the changed one fail. Mutation check in a scratch copy: dropping the adapter's sessions check fails the copied-request case.

Gaps skipped: a write a site callback makes after losing the transaction (saved on its own before the plugin can look; the README says so), `isMinor` (given no request), a transaction the database server itself ends, and the SQL adapter (not installed here, so its sessions list wasn't checked).

## 2026-11-27: no failure leaves a rolled-back transaction unseen

166 tests (6 added, in `inside the caller’s transaction`). A stand-in host route begins a transaction, writes A, runs a step, writes B and commits. The saved result must never be B alone.

| Promise | Test |
| --- | --- |
| A failing users read hook doesn't touch the transaction (A and B saved); a failing account read is passed on (neither saved) | `never leaves B saved without A…` |
| A failed read in `actingFor` comes out of `viaGuardian` | `passes on a failure in actingFor…` |
| `canActAs` answers no and keeps the transaction when the link can't be read | `keeps the transaction when canActAs…` |
| A refusal the site catches, with the actor's read hook failing, keeps the transaction | `keeps the transaction through a refusal…` |
| A failed notice inside a transaction fails the call and the decision stays pending; outside one it's passed over; an account delete fails and the account stays | `doesn’t report a decision as made…` |
| A failing manage rule is passed on inside a transaction and is a refusal outside | `passes on a failing manage rule…` |
| The account found must have exactly the id asked for (on a number-id site, `0x8` reads as 8) | `reads a real number id as before…` |

On 6c48de3, 7 tests fail: the 6 new ones and the changed failing-lookup test. In a scratch copy, removing the exact-id comparison fails the number-id test. That closes the gap the section below lists for it. The lookup no longer uses a Payload operation. A value the adapter can't read as an id (-1 on MongoDB's ids) still counts as no account, covered by `gives an audit trail no guardian`.

Gaps skipped: a transaction the database server itself ends, a host function that catches its own failed read (the README forbids it), a refusal from the record guard caught by a site (Payload rolls that back itself; the README says to end the request), and SQL.

## 2026-11-27: a named actor must be a real account

160 tests (34 added).

| Promise | Test |
| --- | --- |
| 15 actors that are no account (the guardian's id padded or with invisible characters, a zero-width space, -1, the text null, an unused id, a deleted account) are refused by every function that acts for someone, by single record writes and by a bulk update, with nothing written; `viaGuardian` gives null | `when actingFor names …, who is acting is unknown` (2 each) |
| The same when the actor's lookup throws | `refuses everything, and writes nothing, when the actor’s account can’t be looked up` |
| An id with something unseen at an end is refused even if a lookup would find it; clean text and numbers pass the form check | `refuses an id with something unseen at an end…` (stand-in lookup) |
| The lookup joins the caller's transaction | `looks the actor up inside the caller’s transaction` |
| Real number ids work as before; an unused number is refused | `reads a real number id as before…` (a second site) |
| Real text ids work as before | every older test, on MongoDB's text ids |

On 1e00665, the 15 refusal tests, the failing lookup and the number-id test (at its unused number) fail. The stand-in test was added after that run. Mutation check in a scratch copy: leaving the transaction out of the lookup, and dropping the id's form check, are each caught.

Gaps skipped: a users collection with custom text ids, and database id objects as the actor. The exact-id comparison after the lookup has no test of its own: it guards against a database reading one id as another.

The section below describes the form check as first written; this one replaces its last line about real accounts.

## 2026-11-27: only null or undefined means nobody is acting

126 tests (74 added).

| Promise | Test |
| --- | --- |
| Each of 23 answers that name no actor is refused by every function that acts for someone, with nothing written | `when actingFor answers …, who is acting is unknown > refuses every decision…` |
| The same answers refuse a create, update, delete and bulk update on a kid's records, from the guardian's session and the kid's, with nothing written | `… > refuses every write to a kid’s records…` |
| `viaGuardian` gives null for them | `… > gives an audit trail no guardian` |
| null and undefined leave each person's own session working, others refused, the record guard on the signed-in account, and the site's jobs running | `when actingFor answers null/undefined, nobody is acting for anyone` (2 each) |
| An actor given as a record with an id is read | `reads an actor given as a record with an id` |

On f27b0d9, 17 of these fail: both refusal tests for `false`, `0`, `''` and `NaN`, and the record writes for nine answers with an unusable actor. The rest were already refused there and are kept as coverage.

Every reader of `actingFor` (the functions' session check, the record guard, the bulk guard and `viaGuardian`) goes through `actingNow`. A throw is covered by `refuses when who is acting can’t be told` and `refuses when it can’t tell who is writing` for the record guard.

Gaps skipped: whether a named actor is a real account (the plugin checks the form of the id only), and no new mutation check.

## 2026-11-27: decisions need the person's own session

52 tests. Promises and the tests that prove them, in `decisions on an account need that person’s own session`:

| Promise | Test |
| --- | --- |
| Every function that acts for someone (11) refuses while someone else acts for that person, with its not-found answer, and writes nothing (plugin rows, the site's records, events and notices are compared before and after) | `refuses every decision while someone else acts…` |
| The same with no `req`, nobody signed in, another person's session, or an account from another sign-in collection | `refuses when there is no session, or it is someone else’s` |
| Fails closed when `actingFor` throws or names no actor | `refuses when who is acting can’t be told` |
| The record guard refuses when `actingFor` names no actor | `refuses a write to a kid’s record when the switcher says someone is acting but not who` |
| Each function still works from the person's own session; a guardian switched into the kid's account suggests in their own name | `still works from each person’s own session…`, and every older test, which now passes the person's own `req` |
| `decideApproval` answers not found and changes nothing for a guardian who can't decide now, even on an expired request | `answers not found, and leaves the request as it was…` |
| `useLinkCode` answers `badCode` for every rule a link breaks, and no link is made | `links > refuses a minor as guardian…`, `lets a manager raise…`, `treats an age it can’t tell as no…`, `closes the gaps…` |

All of the new tests failed on the code before the change. Spot mutation check, in the working copy and restored after: six guards removed one at a time (the session check in one function, the no-actor refusal, the sign-in collection check, the fail-closed catch, the expiry pre-check, the single code answer); each was caught.

Checked and left alone, with why: `canActAs`, `activeLink`, `pendingCount` and `viaGuardian` only read, from ids the caller gives; `endComeOfAge` and `pruneLinkCodes` are the site's daily jobs, with no person; the plugin adds no REST endpoints, and its collections refuse every API write (`access`).

Gaps skipped: Hats as the real switcher (a header stands in for it), and GraphQL (same access functions as REST).

## 2026-11-10: 0.1.0

| Promise | Test |
| --- | --- |
| A link by code from either side; used once; the same answer for wrong, used and expired codes; one's own code refused | `links` (2) |
| A minor can't be a guardian, an adult can't be the minor, no duplicates, 2 guardians, 5 kids, a manager's raised limit | `links` (2) |
| One person per code, and one link per last place, even at the same moment | `links` (2) |
| Ending by either side or staff, kept; coming of age stops access at once and in the daily run | `links > ends…` |
| canActAs: self, guardian, no, and no on any error | `canActAs` |
| viaGuardian for an audit trail | `canActAs > tells an audit trail…` |
| The kid always decides: every direct write by a linked guardian refused (create, update, delete; switched in or not); refused when the writer or the link can't be checked | `the kid always decides` (3) |
| Suggestions: approve (the minor's own access, the suggested time), create and delete, conflict needs replace, gone, decline, reopen, withdraw, no expiry, only the minor decides, only a guardian suggests | `the kid always decides` (5) |
| Requests: every guardian told, the first decision wins, a failed apply leaves it pending, strangers refused, expiry, no guardian, unknown kind | `requests` (2) |
| Access: two sides and staff only, no API writes, codes unreadable | `access` |
| Events carry references only | `access > records events…` |

Mutation check: 16 guards, all caught, three of them only after the tests above were added: a link lookup that fails, one code used at once, and the minor's own access on approval. Dropping the `usedAt` check in the code lookup alone isn't caught, because the conditional claim catches the same reuse. It's kept as a second layer.

Gaps skipped: Hats' real switcher (the site's), and the notices' delivery (Notifications' own tests).

## 2026-11-10: after the security read of b602123

Ten tests added in `what the security read found`:
- a later hook filling in the owner;
- the owner-field type and `actingFor` refused at start-up;
- an age that can't be told;
- the other guardians notified;
- the same pair twice at once;
- staff checks and `setKidLimit`;
- withdrawn suggestions;
- guardians reading requests sent to them, and `apply` running as the minor;
- the time field on edits, and expiry kept;
- the six mutations the read found surviving (another sign-in collection, a moved record, a self-suggestion).

The mutation check catches all 16 fix-related guards.

## 2026-11-10: after the second read (8934e56)

- A bulk update whose owner a later hook sets is refused with nothing saved; the guard now also runs last in `beforeChange`. Removing that last guard fails the new test.
- An owner field with its own `beforeChange` hook is refused at start-up (tested, and mutation-checked).
- An ex-guardian no longer reads the kid's requests (tested).

## 2026-11-10: after the third read (3ba8a9d)

- A bulk update by an active guardian on a listed collection is refused before anything runs, closing the last path (a hook on another field moving the owner). A single update with that hook is caught after the write and rolled back. A non-guardian's bulk update still works. If the check can't tell, it refuses. All three tested; removing the guard or its fallback fails a test.

## 2026-11-13: after the final security read (cddb859)

44 tests. Added in `the final security read`:
- a throwing `access.manage`: REST GET of guardianships gives 403, `endLink` with `asStaff` and `setKidLimit` refuse;
- `decideApproval` refused after the kid comes of age, while the guardian's age is unknown, and for the kid themself;
- an ex-guardian can't read a request they decided, still reads their own suggestions, and `decidedBy` is for managers only;
- two decisions at once: the loser gets `notPending` with a 409 (decideApproval and approveSuggestion, four rounds each), and `lostRace` knows the code and the label;
- the six guards the last mutation check left uncaught: an owner value the guard can't read, a known adult actor in `canActAs`, an `isMinor` answer that isn't a boolean, the `kidLimit` read needing exactly true, the conditional move with a stale read, the expiry check inside the transaction;
- a deleted account's links end with `account-deleted`, freeing the minor's place;
- suggested data over 64 KB, or not JSON, is refused.

Mutation check, in a throwaway copy: 24 mutants of the new guards, all caught. Five survived the first run (the `via` check in `decideApproval`, each half of `lostRace`, the 409 after a lost move) and one didn't apply; the tests above were then added and all six are caught.

Gaps skipped: GraphQL (same access functions as REST), a real role switcher, uploads on a listed collection, a real localized owner field (the hook is called directly), and deletes through REST or the admin panel.


## 2026-11-13: follow-ups from the approval of 03ec633

46 tests. Added:
- a write conflict inside `apply` that has nothing to do with another decision answers `busy` (409), the request stays pending, and a retry approves it; the race test still gives `notPending` to the loser;
- when `onEvent` throws during a user delete, the account is kept, the link stays active, the suggestion stays pending and the request's audience is unchanged.

Mutation check, in a throwaway copy: 6 of 6 caught (busy never given, busy always given, and each of the four places the delete's `req` is passed on).

## 2026-12-13 (K1302)

Covered: a link that has ended gives the ex-guardian nothing more. `reopenSuggestion` refuses (`guardianGone`) when the suggesting guardian is no longer linked, and `withdrawSuggestion` answers an ex-guardian `notFound` like a stranger. Added 1 test, which fails on main. Not covered: GraphQL (not installed here).
Review round: a link that ends between the reopen check and its write left a pending suggestion, so the minor's later decision still sent the ex-guardian a notice. `approveSuggestion` and `declineSuggestion` now check the link again before sending it (1 more test, fails without the check). Not fixed here: `requestApproval` has the same race on main for its audience (low, own task), and coming of age before the daily run still counts as linked.

## 2026-12-13 (K1303)

Covered: a link ending between the guardian list and the notices in `requestApproval`: the ex-guardian is taken off the audience and not told, the linked guardian still is. 1 new test, failing before the change. Not covered: the coming-of-age gap (K1302 audit) and a database failure inside the recheck (logged, treated as ended).
Review round: the ex-guardian could still be told after the first recheck, and the audience write could put them back. Notices now check the link right before each send and go before the host event; only the ended guardians are removed from the re-read audience; a failed read keeps the guardian on the audience and tells them nothing, and the minor gets noGuardian only if every link ended (1 more test). Not fixed: no event records a request that was made and withdrawn, and the minor sees a withdrawn request they never withdrew; requestApproval has no transaction, so a failed audience write leaves it pending (as on main); decideApproval checks the link, not the audience, for a guardian linked after the request (as on main).
Accepted after round 2: the stored audience can still name an ex-guardian if their link ends between the audience read and write (reads and decisions re-check); if every link read fails before the notices, the request stays pending with nobody told and no error to the minor (nothing leaks).
