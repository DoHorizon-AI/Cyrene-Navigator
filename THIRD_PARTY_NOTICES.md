# Third-party notices / 第三方依赖

[Cargo.lock](Cargo.lock) records resolved versions and registry checksums. Use `cargo tree --locked` to inspect the dependency graph and `cargo metadata --locked --format-version 1` to inspect package licenses. Dependency licenses remain with their authors.

| Direct dependencies | Declared license |
| --- | --- |
| anyhow, base64, clap, hex, hmac, rand, reqwest, serde, serde_json, sha2, tempfile | MIT OR Apache-2.0 |
| rusqlite, serde_yaml, tokio | MIT |

The bundled SQLite engine comes from libsqlite3-sys. The [SQLite copyright notice](https://www.sqlite.org/copyright.html) describes the public domain dedication. Bubblewrap, ACP providers and Cordis plugins are installed separately. No third-party Harness source or model weights are bundled.

具体依赖版本和校验值见 Cargo.lock。发布者应保留所分发依赖的许可文件和声明。
