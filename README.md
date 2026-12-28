# Apollo Prospecting Agent

Finds people at the companies you name through Apollo and brings them into your CRM. A person checks everything before anything is written.

**How it works.** The agent searches Apollo for people with the job titles you give and looks up the companies in your CRM. It files each company and person as an item. You decide on each item in one review, and you can change it there. After the approval, the publish card shows the same items. **Allow** releases them: the companies are written first, then their people. With a `listId` the people are also added to that CRM list. If one item is not approved, nothing is written.

**Limits.** A review holds at most 50 records, companies included.

The agent looks for a company in your CRM by name and recognises it by its web address. If it finds none that way, it prepares a new company. If several companies, or two results of the search, share a web address or a CRM ID, it leaves them out and says so.

The agent does not look for people in your CRM. A person who is already there is prepared as new, so look before you approve.

A new company needs a web address. A person of a new company is linked to it by the company's name and web address. If you change one of them in the review, change it at the company and at its people. If a new company is not written, its people are not written either.

Each released item is written at most once. The last message says how many the CRM confirmed and names each one that was left out or is not certain. Check those in the CRM, then start the agent again; it prepares the saved people as new too.

**Install.** Needs `@cinatra-ai/crm-artifacts` (^0.1.1), `@cinatra-ai/crm-connector` (^0.1.7), a connected CRM and a connected Apollo account.

**API contract.** Inputs: `organizationDomains` (required), `titlePatterns` (default CEO, CTO, VP Engineering, Head of Sales), `maxPersons` per company (default 10, at most 25) and `listId`. Outputs: `accountIds`, `contactIds`, `apolloHitCount`, `addedToList` and `failures`.

**Development.** The flow lives in `cinatra/oas.json`. The contract tests use Node's test runner and jq.

## Works with

- Apollo
- Any CRM that the CRM connector supports, for example Twenty

## Capabilities

- Find people at given companies by job title
- File companies and people for one review
- Create people, and create or update companies, in the CRM only after the release
- Add the written people to a CRM list
