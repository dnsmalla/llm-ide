# Ubuntu 20.04 SQLite module

The Linux server bundle's normal `better-sqlite3` prebuild needs glibc 2.34. Ubuntu 20.04 has glibc 2.31,
so SSH-server installs on 20.04 use the `-compat` bundle built by `.github/workflows/sqlite-linux-compat.yml`.

The pinned module and its `.sha256` live here so a release build can produce the compat bundle without a
manual download. The staging script checks the checksum and the better-sqlite3 version before using it.
