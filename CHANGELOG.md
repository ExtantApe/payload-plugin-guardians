# Changelog

## Unreleased

Changes how the functions are called, so the next release should be 0.2.0.

- **Decisions on an account need that person's own session.** `createLinkCode`, `useLinkCode`, `endLink`, `setKidLimit`, `suggest`, `approveSuggestion`, `declineSuggestion`, `reopenSuggestion`, `withdrawSuggestion`, `requestApproval` and `decideApproval` now require `req`. Each checks it before anything else: the person really acting, as `actingFor` says, must be the person the call names. While someone else acts for them, or when `req` is missing, nobody is signed in on it, it's another person's session, or `actingFor` throws or names no actor, the call is refused with that function's not-found answer and nothing is written. A guardian switched into a kid's account can still `suggest` in their own name. **Upgrading:** pass the route's `req` to each of these calls; a call without it is refused.
- The record guard also refuses a write when `actingFor` says someone is acting but doesn't say who.
- `useLinkCode` answers `badCode` for every rule a link would break once the code is claimed, the same as a wrong, used or expired code, so the person entering it learns nothing about who made it. The codes `guardianIsMinor`, `notMinor`, `unknownAge`, `alreadyLinked`, `tooManyGuardians` and `tooManyKids` no longer reach the caller from it.
- `decideApproval` answers `notFound`, and leaves the request as it was, for someone who can't decide it now (the kid came of age, say), expired or not.

Tested: 52 integration tests on a real MongoDB in memory, twice. Each function is called from a session where someone else acts for the person, with no `req`, with nobody signed in, from another person's session, from an account in another sign-in collection, and with an `actingFor` that throws or names no actor; every call is refused and nothing in the plugin's collections, the site's records, events or notices changes. The new tests failed on the code before the change, and a spot mutation check (six guards removed one at a time) was caught each time. Not tested: a real site, Hats as the switcher (a header stands in for it), GraphQL and REST routes of a site's own (the plugin adds none).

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
