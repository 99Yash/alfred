# React Doctor false positives (apps/web)

The `/doctor` playbook reads this file in its Filter step. The `react-doctor` CLI does not read it, so an entry is a reviewed verdict, not a suppression.

## react-doctor/no-array-index-as-key

An index key is correct only for stateless, positional rows that have no domain id and never reorder or filter. Write the reason at the site, in an `oxlint-disable-next-line react/no-array-index-key -- <reason>` comment.
