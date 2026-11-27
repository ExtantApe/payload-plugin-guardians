# Changelog

## Unreleased

Changes how the functions are called, so the next release should be 0.2.0.

- **Decisions on an account need that person's own session.** `createLinkCode`, `useLinkCode`, `endLink`, `setKidLimit`, `suggest`, `approveSuggestion`, `declineSuggestion`, `reopenSuggestion`, `withdrawSuggestion`, `requestApproval` and `decideApproval` now require `req`. Each checks it before anything else: the person really acting, as `actingFor` says, must be the person the call names. While someone else acts for them, or when `req` is missing, nobody is signed in on it, it's another person's session, or `actingFor` throws or names no actor, the call is refused with that function's not-found answer and nothing is written. A guardian switched into a kid's account can still `suggest` in their own name. **Upgrading:** pass the route's `req` to each of these calls; a call without it is refused.
- The record guard also refuses a write when `actingFor` says someone is acting but doesn't say who.
- **Only null or undefined from `actingFor` means nobody is acting for anyone.** Any other answer must name the actor, as a number other than 0, or text that isn't empty and has no space or invisible, format or control character at either end, or a record with such an `id`. Otherwise (`false`, `0`, `''`, `NaN`, `{}` and so on) who is acting is unknown: the functions above and the record guard refuse and write nothing, and `viaGuardian` gives null. The type now allows `undefined`. **Upgrading:** check that your `actingFor` never answers `false` or `''` for "nobody", including for your own jobs.
- **A named actor must be an account in the users collection.** It's read on each check, inside the caller's transaction when there is one. If no account has exactly that id, or the read fails, who is acting is unknown: refused, with nothing written, and `viaGuardian` gives null. **Upgrading:** if acting staff live in another collection, their writes to listed records, and their calls to the functions above while acting for someone, are now refused. That is intended.
- The README says what the check can see: only the account switches that `actingFor` reports.
- `useLinkCode` answers `badCode` for every rule a link would break once the code is claimed, the same as a wrong, used or expired code, so the person entering it learns nothing about who made it. The codes `guardianIsMinor`, `notMinor`, `unknownAge`, `alreadyLinked`, `tooManyGuardians` and `tooManyKids` no longer reach the caller from it.
- `decideApproval` answers `notFound`, and leaves the request as it was, for someone who can't decide it now (the kid came of age, say), expired or not.

Tested: 160 integration tests on a real MongoDB in memory, twice. Each function is called from a session where someone else acts for the person, with no `req`, with nobody signed in, from another person's session, from an account in another sign-in collection, and with an `actingFor` that throws or names no actor; every call is refused and nothing in the plugin's collections, the site's records, events or notices changes. The new tests failed on the code before the change, and a spot mutation check (six guards removed one at a time) was caught each time. For `actingFor`'s answers, 23 that name no actor are each tried against every function above and against record creates, updates, deletes and a bulk update from the guardian's and the kid's sessions, with nothing written; null and undefined still work. 17 of these tests failed on the code before that change; the other answers were already refused there. For the account check, 15 actors that are no account (padded and invisible-character ids, -1, the text null, unused and deleted ids) and a failing lookup are refused for the functions, record writes and a bulk update, with nothing written; number ids are tried on a second site, the lookup inside an open transaction, and the id's form against a stand-in lookup. 17 of the account-check tests failed on the code before it; the transaction test passed there, which read no account, and fails if the lookup leaves the transaction out. Not tested: SQL or database id objects as the actor, a users collection with custom text ids, a real site, Hats as the switcher (a header stands in for it), GraphQL and REST routes of a site's own (the plugin adds none).

## 0.1.0 (2026-11-14)

First version, from the owner's decisions on minors and guardians, where the kid always decides:
- links by a code handed over in person, with the limits held under a race;
- `canActAs`;
- a guardian's direct writes to a minor's listed records refused, and changes made as suggestions the minor approves, declines or reopens, applied with the minor's own access and the time they were suggested;
- requests from the minor to a guardian, with the first decision winning;
- coming of age;
- notices through Notifications, and events, with no names or ages;
- `viaGuardian` for an audit trail;
- links end when either account is deleted, inside the delete's transaction, and suggested data is capped at 64 KB;
- a decision that fails on an unrelated write conflict answers `busy`, so it can be tried again.

Tested: 46 integration tests on a real MongoDB in memory, with a mutation check on the guards after each security read. Not tested: a real site, GraphQL, a real role switcher such as Hats', uploads on a listed collection, and a legal review (needed before any site turns it on).
