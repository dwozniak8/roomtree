# Contributing to Roomtree

Thank you for helping. For anything larger than a small fix, please open an issue first, so that we
can agree on the approach before you spend time on it.

## Set up

You need Node.js 24, pnpm 10 and Docker. No accounts or paid services are needed.

```console
pnpm install
pnpm test
```

The tests start PostgreSQL and two storages and two mail servers in containers, so Docker must be running. A few tests of
`drive` and `mail` use Google Chrome, and are skipped when it is not installed.

| Command             | What it does                                                           |
| ------------------- | ---------------------------------------------------------------------- |
| `pnpm check`        | checks formatting and code style with Biome                            |
| `pnpm fix`          | fixes what Biome can fix; on commit, only in staged files              |
| `pnpm typecheck`    | checks types                                                           |
| `pnpm test`         | builds everything and runs all tests                                   |
| `pnpm generate`     | updates the OpenAPI documents and the SDK after an API change          |
| `pnpm test:example` | plays the example page in Chrome; [start it](examples/README.md) first |

## Before you open a pull request

- Add a test that fails without your change.
- Run `pnpm generate` if you changed a route, and commit the result.
- Describe a new error code in `docs/errors.md`, where the errors are in alphabetical order. A test
  checks this.
- After changing a database schema, run `pnpm --filter @roomtree/core db:generate`, or the same for
  `@roomtree/chat`, `@roomtree/drive` or `@roomtree/mail`.
- Look for a popular package before writing your own solution, but add one only when it clearly
  simplifies the code. Its license must be compatible with Apache 2.0.
- Add a line to `CHANGELOG.md` if users will notice the change.
- Write code, comments and commit messages in English. Commit messages follow
  [Conventional Commits](https://www.conventionalcommits.org/).

CI checks formatting, types, tests, generated files, migrations and licenses. Reviewers check the
rest. By contributing, you agree that your work is licensed under the
[Apache License 2.0](LICENSE), and to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
