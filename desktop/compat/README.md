# Ubuntu 20.04 SQLite module

Holds the pinned `better-sqlite3-<version>-linux-x64-glibc2.28.node` and its `.sha256` for the `-compat` SSH server
bundle. Why it exists and how staging finds and checks it: [PACKAGING.md](../PACKAGING.md#where-the-linux-bundle-comes-from)
("Compat build"). The module is rebuilt by `.github/workflows/sqlite-linux-compat.yml`.
