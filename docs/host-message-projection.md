# Transactional host message projections

A trusted host can supply one `messageProjection` per database handle to
`createEngine`. Omission costs no database writes and requires no new tables.
A shared handle keeps its provider across internal apps and nested transactions.
Use a new handle to retire the provider.

The [port](../packages/engine/src/ports/messageProjection.ts) accepts server
identifiers and the message kind. A thread supplies its root and immediate
parent. Channel and webhook posts supply parsed handles as transient inputs.
A webhook mention is untrusted input, including when its author field looks
like a person. Resolve names against membership in the transaction. Never
grant authority based on a mention, observer event or device registration.

Build lazy statements with the supplied database handle. They run inside
the message transaction or D1 batch. An error rejects the entire message.
An adapter lacking atomic writes cannot use this extension. Both private
notice routes are excluded. No message body, private evidence, credentials,
attachments or metadata are passed to the builder.

A host can use an insert-select to capture an audience or maintain a
transactional index. Bound writes, key records by workspace and message ID,
define retention and deletion behavior and handle overflow explicitly. Keep
external calls outside admission. A separate consumer needs its own durable
cursor, current authorization checks and idempotency. The port never reads,
claims or settles delivery mailboxes. Any change to a provider or its schema
requires testing against the host's actual database dialect before rollout.
