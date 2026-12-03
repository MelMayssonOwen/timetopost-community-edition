# Contributing

Thanks for helping with TimeToPost Community Edition. Bug reports, fixes and new network adapters are welcome.

## Reporting a bug

Open an issue with:

- What you did, what you expected and what happened
- The network involved, if any
- Your setup: SQLite or Postgres, Docker version, and the commit you run
- Relevant log lines from `docker compose logs app`

Remove tokens, passwords, API keys and private URLs from logs before you paste them. For security problems, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Install and run the checks:

   ```sh
   npm install
   npm run typecheck
   npm test
   ```

3. Keep the change focused. One fix or feature per pull request.
4. Add or update tests in `test/` for scheduler, store or adapter behaviour you change.
5. Open a pull request that says what changed and how you tested it.

## Adding a network

Each network is one adapter in `src/networks/`, registered in `src/networks/index.ts`. Look at an existing adapter of the same kind (for example `mastodon.ts` for a token-based network, `oauth.ts` for OAuth) and follow it:

- Use the shared `request` helper in `src/networks/http.ts` for timeouts and transport errors, and pass the network's Retry-After back the way the other adapters do.
- Mark errors as retryable only when the network did not accept the post. A send that may have reached the network must not be retried automatically.
- Never log credentials. Credentials are stored encrypted through the vault in `src/crypto.ts`.
- Add adapter tests with a mocked `fetch` in `test/adapters.test.ts`.

Say in the pull request whether you published a real post with it.

## License

By contributing, you agree that your contribution is licensed under the GNU Affero General Public License v3.0, the license of this project.
