# Backlog

Every open item below becomes one task:

    codex-soma enqueue --markdown examples/backlog.md --repo app

The indented lines are the brief. A lead gets nothing but this text and the repository, so say what "done" means and
what to leave alone.

## Reports

- [ ] export-csv: Export the report as CSV
  Add an "Export" button to the report page. The file has the rows and columns that the table shows, in the same order,
  with the filter applied.
  Done when tests cover an empty table, a filtered one, and a value that contains a comma.
  Leave the layout of the page alone.
  verify: npm test

- [ ] slow-search: Find out why the search is slow
  Searching 10,000 orders takes several seconds. Measure where the time goes and write it down in docs/search.md: what
  is slow, how you measured it, and two or three ways to fix it, with what each would cost.
  Don't change any code.

- [x] login-redirect: Return to the page you came from after logging in
  Finished items are skipped, so you can keep them.

## Later

- A line without a checkbox is a note, not a task.
