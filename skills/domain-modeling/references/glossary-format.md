# Glossary format

A project's glossary is one `CONTEXT.md` file. Each term gets one line: what it is, a concrete example, and the words to avoid.

## Structure

```md
# {Project name} glossary

{One or two sentences on the domain this project works in.}

## Ordering

- **Order**: a customer's request for goods, such as three books shipped to one address. _Avoid_: purchase, transaction.
- **Customer**: a person or organization that places orders, such as a school buying textbooks. _Avoid_: client, buyer, account.

## Billing

- **Invoice**: a request for payment sent after delivery, such as the bill for those three books. _Avoid_: bill, payment request.
```

## Rules

- **Be opinionated.** When several words exist for one concept, pick the best one and list the others under `_Avoid_`.
- **Keep each term to one line.** Define what the thing is, not what it does, and give one concrete example from the project.
- **Include only terms specific to this project.** General programming concepts, such as timeouts, error types and utility patterns, stay out even when the project uses them heavily. Before adding a term, ask whether it is a concept of this domain or a general programming one. Only the first belongs.
- **Group terms under subheadings** when natural clusters emerge, such as one per area of the domain. When every term belongs to one area, a flat list is fine.
- **Mark an unresolved term as unresolved**, with the open question, until the user settles it.
- **Link, don't copy, a repository's public terms.** When a code repository the project owns defines terms in its own docs, link to them from the glossary.
