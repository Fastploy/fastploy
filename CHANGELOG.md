# Changelog

## [0.96.3](https://github.com/Fastploy/fastploy/compare/v0.96.2...v0.96.3) (2027-01-01)

### Bug Fixes

* **backups:** pause scheduled database backups during intentional stops ([#222](https://github.com/Fastploy/fastploy/issues/222)) ([33207a7](https://github.com/Fastploy/fastploy/commit/33207a778ecdb672ac0616e5da6329233c41648a))
* **runtime:** discard stale scaling decisions after rollout changes ([#223](https://github.com/Fastploy/fastploy/issues/223)) ([480f5dc](https://github.com/Fastploy/fastploy/commit/480f5dc1f00255945dd452045837bdf8dbf40511))

## [0.96.2](https://github.com/Fastploy/fastploy/compare/v0.96.1...v0.96.2) (2026-12-31)

### Bug Fixes

* **runtime:** protect backup recovery and restore capacity after failed rollouts ([#219](https://github.com/Fastploy/fastploy/issues/219)) ([febb2c9](https://github.com/Fastploy/fastploy/commit/febb2c94fb62e86227c9402b0d9d04bf9ef7c770))

## [0.96.1](https://github.com/Fastploy/fastploy/compare/v0.96.0...v0.96.1) (2026-12-28)

### Bug Fixes

* make every claim true, and clean up backups in your own storage ([#216](https://github.com/Fastploy/fastploy/issues/216)) ([4090e93](https://github.com/Fastploy/fastploy/commit/4090e93aab7d40e8c39f5b75c4caba60537581bc))

## [0.96.0](https://github.com/Fastploy/fastploy/compare/v0.95.1...v0.96.0) (2026-12-28)

### Features

* **dashboard:** polish the dashboard and choose PostgreSQL extensions before the first deploy ([#215](https://github.com/Fastploy/fastploy/issues/215)) ([4d74cf0](https://github.com/Fastploy/fastploy/commit/4d74cf093f7774693a0f386b3df6b2e6f1a61984))

## [0.95.1](https://github.com/Fastploy/fastploy/compare/v0.95.0...v0.95.1) (2026-12-28)

### Bug Fixes

* **worker:** keep a busy control plane from giving up on placement ([#213](https://github.com/Fastploy/fastploy/issues/213)) ([40b464f](https://github.com/Fastploy/fastploy/commit/40b464f9f4e4b725f6ce5ac0b23a6a198cb75da3))

### Performance Improvements

* **compute:** shorten the time a database is away while it moves ([#212](https://github.com/Fastploy/fastploy/issues/212)) ([2c9fc6a](https://github.com/Fastploy/fastploy/commit/2c9fc6a1a490326dd80b8e107b218b8aee3ca4f2))

## [0.95.0](https://github.com/Fastploy/fastploy/compare/v0.94.1...v0.95.0) (2026-12-27)

### ⚠ BREAKING CHANGES

* choose and move database Servers, disks that take only what is used, and Volumes that grow ([#211](https://github.com/Fastploy/fastploy/issues/211)) ([18e70d5](https://github.com/Fastploy/fastploy/commit/18e70d5eece8df15edc70066e24956357d846c35))

### Features

* choose and move database Servers, disks that take only what is used, and Volumes that grow ([#211](https://github.com/Fastploy/fastploy/issues/211)) ([18e70d5](https://github.com/Fastploy/fastploy/commit/18e70d5eece8df15edc70066e24956357d846c35))

## [0.94.1](https://github.com/Fastploy/fastploy/compare/v0.94.0...v0.94.1) (2026-12-27)

### Bug Fixes

* **databases:** update a database on a full Server, and keep Backup tests for one that restarts ([#210](https://github.com/Fastploy/fastploy/issues/210)) ([4cda101](https://github.com/Fastploy/fastploy/commit/4cda101a99d544e08955ce6369566e7ec1188f28))

## [0.94.0](https://github.com/Fastploy/fastploy/compare/v0.93.8...v0.94.0) (2026-12-27)

### Features

* **databases:** update MySQL, MariaDB, MongoDB, ClickHouse and Redis from the dashboard ([#209](https://github.com/Fastploy/fastploy/issues/209)) ([b44af70](https://github.com/Fastploy/fastploy/commit/b44af7009df4da472300642e2cbfe42e8322583c))

## [0.93.8](https://github.com/Fastploy/fastploy/compare/v0.93.7...v0.93.8) (2026-12-26)

### Bug Fixes

* **deps:** offer ClickHouse 26.8.77.10 ([#208](https://github.com/Fastploy/fastploy/issues/208)) ([c41ceb5](https://github.com/Fastploy/fastploy/commit/c41ceb5a2e60d63919126009727b3e5a8a83f9aa))

## [0.93.7](https://github.com/Fastploy/fastploy/compare/v0.93.6...v0.93.7) (2026-12-26)

### Bug Fixes

* **runtime:** start a Replica once the other Servers let it in ([#207](https://github.com/Fastploy/fastploy/issues/207)) ([3786737](https://github.com/Fastploy/fastploy/commit/378673785aee6112800b63d7d2802fb408a58f10))

## [0.93.6](https://github.com/Fastploy/fastploy/compare/v0.93.5...v0.93.6) (2026-12-26)

### Bug Fixes

* **runtime:** keep an old Replica until its container is gone, and stop it once ([#205](https://github.com/Fastploy/fastploy/issues/205)) ([4189d5f](https://github.com/Fastploy/fastploy/commit/4189d5f732b22ba5b19ae0afea8e3eebffdb842b))
* **runtime:** deploy on without a Server that went quiet while an old Replica stopped there ([#206](https://github.com/Fastploy/fastploy/issues/206)) ([8b3c009](https://github.com/Fastploy/fastploy/commit/8b3c009feecfea57dbb16a11828e122858e8e33d))

## [0.93.5](https://github.com/Fastploy/fastploy/compare/v0.93.4...v0.93.5) (2026-12-26)

### Bug Fixes

* **agent:** answer containers' DNS while ports and firewall tables are read ([#204](https://github.com/Fastploy/fastploy/issues/204)) ([f65a06e](https://github.com/Fastploy/fastploy/commit/f65a06ef4d801328d9a958c5bada1c32ca5c92f7))

## [0.93.4](https://github.com/Fastploy/fastploy/compare/v0.93.3...v0.93.4) (2026-12-26)

### Bug Fixes

* **deps:** run every component at its latest version, and let a new container reach DNS at once ([#203](https://github.com/Fastploy/fastploy/issues/203)) ([47ae9e5](https://github.com/Fastploy/fastploy/commit/47ae9e562708e4b653609808d9a723a644511204))

## [0.93.3](https://github.com/Fastploy/fastploy/compare/v0.93.2...v0.93.3) (2026-12-26)

### Bug Fixes

* **alerts:** stop the false alerts a slow start or a missing image raised ([#202](https://github.com/Fastploy/fastploy/issues/202)) ([e48e2b3](https://github.com/Fastploy/fastploy/commit/e48e2b330eaf3fef74d3cde592609521637507d3))

## [0.93.2](https://github.com/Fastploy/fastploy/compare/v0.93.1...v0.93.2) (2026-12-24)

## [0.93.1](https://github.com/Fastploy/fastploy/compare/v0.93.0...v0.93.1) (2026-12-24)

### Bug Fixes

* **web:** open a deploying App at its deploy, and stop keeping replaced Deployments' settings ([#200](https://github.com/Fastploy/fastploy/issues/200)) ([66ba4eb](https://github.com/Fastploy/fastploy/commit/66ba4ebf13063f5afd73c400f5da726704783b64))

## [0.93.0](https://github.com/Fastploy/fastploy/compare/v0.92.1...v0.93.0) (2026-12-23)

### Features

* make the dashboard and control plane faster, and match the docs to the code ([#199](https://github.com/Fastploy/fastploy/issues/199)) ([7a05368](https://github.com/Fastploy/fastploy/commit/7a053688ea707af1c241b8bbffa20f32aa86ce74))

## [0.92.1](https://github.com/Fastploy/fastploy/compare/v0.92.0...v0.92.1) (2026-12-22)

### Bug Fixes

* **web:** keep the canvas's Internet lines after a deletion, and open long logs at their end ([#196](https://github.com/Fastploy/fastploy/issues/196)) ([8b04c48](https://github.com/Fastploy/fastploy/commit/8b04c48c73a46704e1b5725192bca8b9ca26c9d7))

## [0.92.0](https://github.com/Fastploy/fastploy/compare/v0.91.1...v0.92.0) (2026-12-20)

### Features

* **deploy:** run the control plane on PostgreSQL 19 ([#195](https://github.com/Fastploy/fastploy/issues/195)) ([3aa802b](https://github.com/Fastploy/fastploy/commit/3aa802b4634e92a74aeb920da1707155fdea6c36))

## [0.91.1](https://github.com/Fastploy/fastploy/compare/v0.91.0...v0.91.1) (2026-12-20)

### Bug Fixes

* **apps:** draw the shell with the DOM renderer, not WebGL ([#194](https://github.com/Fastploy/fastploy/issues/194)) ([ba0bb92](https://github.com/Fastploy/fastploy/commit/ba0bb9267f757fdbb6033fbdff28bff8b2834598))

## [0.91.0](https://github.com/Fastploy/fastploy/compare/v0.90.15...v0.91.0) (2026-12-20)

### ⚠ BREAKING CHANGES

* **apps:** remove the Server terminal and make the App shell one click ([#193](https://github.com/Fastploy/fastploy/issues/193)) ([89afbfa](https://github.com/Fastploy/fastploy/commit/89afbfabc116b8b14500ee6c2074c31d6544645e))

### Features

* **apps:** remove the Server terminal and make the App shell one click ([#193](https://github.com/Fastploy/fastploy/issues/193)) ([89afbfa](https://github.com/Fastploy/fastploy/commit/89afbfabc116b8b14500ee6c2074c31d6544645e))

## [0.90.15](https://github.com/Fastploy/fastploy/compare/v0.90.14...v0.90.15) (2026-12-20)

### Bug Fixes

* **cron:** let a Cron job's run reach Apps on the other Servers ([#192](https://github.com/Fastploy/fastploy/issues/192)) ([90d9e28](https://github.com/Fastploy/fastploy/commit/90d9e2807ba6094edc24957dc10fd6f0da733778))

## [0.90.14](https://github.com/Fastploy/fastploy/compare/v0.90.13...v0.90.14) (2026-12-20)

### Bug Fixes

* **agent:** judge a Server's disk by its reserve, not the loop file's share ([#191](https://github.com/Fastploy/fastploy/issues/191)) ([8d96456](https://github.com/Fastploy/fastploy/commit/8d9645693f10631e720ea3aa6b59b87b52d02e47))

## [0.90.13](https://github.com/Fastploy/fastploy/compare/v0.90.12...v0.90.13) (2026-12-20)

## [0.90.12](https://github.com/Fastploy/fastploy/compare/v0.90.11...v0.90.12) (2026-12-20)

### Bug Fixes

* **security:** keep release keys on main only and patch vulnerable dependencies ([#81](https://github.com/Fastploy/fastploy/issues/81)) ([0258175](https://github.com/Fastploy/fastploy/commit/02581755c028227b2fcc84fcedc5dddf068b8dcf))

## [0.90.11](https://github.com/Fastploy/fastploy/compare/v0.90.10...v0.90.11) (2026-12-20)

### Bug Fixes

* **backups:** show failing schedules, not old failures, and prune Backup history ([#186](https://github.com/Fastploy/fastploy/issues/186)) ([f733ad4](https://github.com/Fastploy/fastploy/commit/f733ad4859092fe33b058cd671751d966c21427e))

## [0.90.10](https://github.com/Fastploy/fastploy/compare/v0.90.9...v0.90.10) (2026-12-19)

### Bug Fixes

* **postgres:** an upgrade waits out the registry's cleanup instead of failing ([#185](https://github.com/Fastploy/fastploy/issues/185)) ([e0ad53d](https://github.com/Fastploy/fastploy/commit/e0ad53dacb7fe541da89c202c66b1e548c2bc105))

## [0.90.9](https://github.com/Fastploy/fastploy/compare/v0.90.8...v0.90.9) (2026-12-19)

### Bug Fixes

* **canvas:** stage services until Deploy, name new Projects, simple database versions and backups ([#184](https://github.com/Fastploy/fastploy/issues/184)) ([15b26c6](https://github.com/Fastploy/fastploy/commit/15b26c6eff30b87c9b1af395a7e49b0898c57766))

## [0.90.8](https://github.com/Fastploy/fastploy/compare/v0.90.7...v0.90.8) (2026-12-19)

### Bug Fixes

* **backups:** the daily sweep removes a deleted Compute's registry ([#181](https://github.com/Fastploy/fastploy/issues/181)) ([d5eb01e](https://github.com/Fastploy/fastploy/commit/d5eb01e4c0fe2acb525ad8b2279fe18e32e4b38b))
* **deploy:** prune the WAL archive by R2's upload time ([#182](https://github.com/Fastploy/fastploy/issues/182)) ([7a6cfd9](https://github.com/Fastploy/fastploy/commit/7a6cfd9e2586c7c09ecf48d0256c047df6456aef))
* **compute:** the Remove Compute dialog says when kept Backups block removal ([#183](https://github.com/Fastploy/fastploy/issues/183)) ([32c1308](https://github.com/Fastploy/fastploy/commit/32c130814f172da4c6fc90729458746f2aac6276))

## [0.90.7](https://github.com/Fastploy/fastploy/compare/v0.90.6...v0.90.7) (2026-12-19)

### Bug Fixes

* **security:** a port that keeps the client's address is expected only where its App runs ([#179](https://github.com/Fastploy/fastploy/issues/179)) ([266760b](https://github.com/Fastploy/fastploy/commit/266760be9d497656a43a927dc247aab99a0cd380))
* **backups:** a test restore of a public MariaDB runs the image's own command ([#180](https://github.com/Fastploy/fastploy/issues/180)) ([eb051ed](https://github.com/Fastploy/fastploy/commit/eb051ed7923827f0e50c01832df75c9ca91d4285))

## [0.90.6](https://github.com/Fastploy/fastploy/compare/v0.90.5...v0.90.6) (2026-12-19)

### Bug Fixes

* **backups:** test restores of public MySQL and MariaDB start without the certificate they don't get ([#178](https://github.com/Fastploy/fastploy/issues/178)) ([a1989fa](https://github.com/Fastploy/fastploy/commit/a1989faf1f96fb4676dd1c207c72a02ef297bbd3))

## [0.90.5](https://github.com/Fastploy/fastploy/compare/v0.90.4...v0.90.5) (2026-12-19)

### Bug Fixes

* **compute:** a generation 1 Compute joins the runtime ([#177](https://github.com/Fastploy/fastploy/issues/177)) ([94c08a8](https://github.com/Fastploy/fastploy/commit/94c08a83c57b94b062c925a954c35d89ab307a0b))

## [0.90.4](https://github.com/Fastploy/fastploy/compare/v0.90.3...v0.90.4) (2026-12-18)

### Bug Fixes

* **ui:** QA Dec 18: a Server filter on Monitoring, dismissible notices, deleted Apps leave at once ([#176](https://github.com/Fastploy/fastploy/issues/176)) ([fd682c1](https://github.com/Fastploy/fastploy/commit/fd682c1386423dae51b554c91fc59d90e2d49340))

## [0.90.3](https://github.com/Fastploy/fastploy/compare/v0.90.2...v0.90.3) (2026-12-18)

### Bug Fixes

* **ui:** QA v0.90.2: Security findings' Server names, deleted Backups, one branch, Alert level on Monitoring ([#175](https://github.com/Fastploy/fastploy/issues/175)) ([7e04304](https://github.com/Fastploy/fastploy/commit/7e0430469c49a7c5af655725aee8f0fc44a4b3f3))

## [0.90.2](https://github.com/Fastploy/fastploy/compare/v0.90.1...v0.90.2) (2026-12-18)

### Bug Fixes

* **ui:** QA v0.90.1 defects: Stacks in ⌘K, log reconnect, Server names, page switches, Backups kept past retention ([#174](https://github.com/Fastploy/fastploy/issues/174)) ([7b5f3be](https://github.com/Fastploy/fastploy/commit/7b5f3bee588da489656aee76450fdb41007f7a95))

## [0.90.1](https://github.com/Fastploy/fastploy/compare/v0.90.0...v0.90.1) (2026-12-18)

### Bug Fixes

* **ui:** QA v0.90.0 defects and the redesign's App panel, canvas and Deployment page ([#173](https://github.com/Fastploy/fastploy/issues/173)) ([a7bdbea](https://github.com/Fastploy/fastploy/commit/a7bdbea263c620445cb9f94c7ea0ad5264f9206e))

## [0.90.0](https://github.com/Fastploy/fastploy/compare/v0.89.1...v0.90.0) (2026-12-17)

### Features

* **ui:** the redesign's Projects cards, filled icons everywhere, and a better App panel ([#172](https://github.com/Fastploy/fastploy/issues/172)) ([94d8be4](https://github.com/Fastploy/fastploy/commit/94d8be409b73cbe87cb25e35bd91004cd12d29c5))

## [0.89.1](https://github.com/Fastploy/fastploy/compare/v0.89.0...v0.89.1) (2026-12-17)

### Bug Fixes

* **ui:** one screen-tall frame, one list limit, and the redesign's Backups rows ([#171](https://github.com/Fastploy/fastploy/issues/171)) ([9225e0b](https://github.com/Fastploy/fastploy/commit/9225e0b7807a520b475dc4a76d8c03f3d3679617))

## [0.89.0](https://github.com/Fastploy/fastploy/compare/v0.88.0...v0.89.0) (2026-12-17)

### Features

* **ui:** the redesign's Domains, Compute, Settings, Platform console, sign-in and Docs ([#170](https://github.com/Fastploy/fastploy/issues/170)) ([f69f4b3](https://github.com/Fastploy/fastploy/commit/f69f4b346eae5bed6ea8c82384f82c40956119c7))

## [0.88.0](https://github.com/Fastploy/fastploy/compare/v0.87.1...v0.88.0) (2026-12-16)

### Features

* **ui:** the redesign's Backups ([#168](https://github.com/Fastploy/fastploy/issues/168)) ([1371fcf](https://github.com/Fastploy/fastploy/commit/1371fcf640a2442380a1a158bdbbe730ea596ca4))

### Bug Fixes

* **auth:** drop the session cookie cache so an Organization switch always sticks ([#167](https://github.com/Fastploy/fastploy/issues/167)) ([0cadee2](https://github.com/Fastploy/fastploy/commit/0cadee25593c9d9ecf67f77e1df9396a3fd1599c))

## [0.87.1](https://github.com/Fastploy/fastploy/compare/v0.87.0...v0.87.1) (2026-12-16)

### Bug Fixes

* **ui:** name the Server on every Server Alert, old and new ([#169](https://github.com/Fastploy/fastploy/issues/169)) ([4682159](https://github.com/Fastploy/fastploy/commit/4682159f4887e784a7e1987784756b4e85c8eb1e))

## [0.87.0](https://github.com/Fastploy/fastploy/compare/v0.86.0...v0.87.0) (2026-12-16)

### Features

* **ui:** the redesign's Monitoring ([#165](https://github.com/Fastploy/fastploy/issues/165)) ([cfc61ff](https://github.com/Fastploy/fastploy/commit/cfc61ff5c6bc5649d7d34da54a84b3ea07e2beb6))

## [0.86.0](https://github.com/Fastploy/fastploy/compare/v0.85.0...v0.86.0) (2026-12-16)

### Features

* **ui:** the redesign's Alerts ([#166](https://github.com/Fastploy/fastploy/issues/166)) ([a9a1ebc](https://github.com/Fastploy/fastploy/commit/a9a1ebca086af4bc67fd863d1ef1b4e01acf73d9))

## [0.85.0](https://github.com/Fastploy/fastploy/compare/v0.84.0...v0.85.0) (2026-12-16)

### Features

* **ui:** the redesign's App panel tabs ([#164](https://github.com/Fastploy/fastploy/issues/164)) ([a0f98a9](https://github.com/Fastploy/fastploy/commit/a0f98a9de09be821b2ea803f6ffede4cb4a24179))

## [0.84.0](https://github.com/Fastploy/fastploy/compare/v0.83.1...v0.84.0) (2026-12-16)

### Features

* **ui:** the redesign's Deployments ([#162](https://github.com/Fastploy/fastploy/issues/162)) ([5b7e457](https://github.com/Fastploy/fastploy/commit/5b7e4575b92638bea7c72cb8e34eb6426b59c9f0))

## [0.83.1](https://github.com/Fastploy/fastploy/compare/v0.83.0...v0.83.1) (2026-12-16)

### Bug Fixes

* **ui:** keep an unknown Project inside the shell ([#163](https://github.com/Fastploy/fastploy/issues/163)) ([c02995d](https://github.com/Fastploy/fastploy/commit/c02995d73023103f9d1ee0407ae8623257066bd0))

## [0.83.0](https://github.com/Fastploy/fastploy/compare/v0.82.0...v0.83.0) (2026-12-16)

### Features

* **ui:** the redesign's Project canvas, App panel shell, Environment crumb and Stack page ([#161](https://github.com/Fastploy/fastploy/issues/161)) ([cdb1d15](https://github.com/Fastploy/fastploy/commit/cdb1d15b04e1e16e1d6f622ad2edfd19fddfc10e))

## [0.82.0](https://github.com/Fastploy/fastploy/compare/v0.81.0...v0.82.0) (2026-12-16)

### Features

* **ui:** the redesign's Projects ([#160](https://github.com/Fastploy/fastploy/issues/160)) ([078ae08](https://github.com/Fastploy/fastploy/commit/078ae0842bf87ea670cd726a543ce33de7317190))

## [0.81.0](https://github.com/Fastploy/fastploy/compare/v0.80.0...v0.81.0) (2026-12-16)

### Features

* **ui:** the redesign's Overview ([#159](https://github.com/Fastploy/fastploy/issues/159)) ([7793089](https://github.com/Fastploy/fastploy/commit/779308914e7cf288b3f7785a97f6233e997ec454))

## [0.80.0](https://github.com/Fastploy/fastploy/compare/v0.79.0...v0.80.0) (2026-12-16)

### Features

* **ui:** switch pages once, with their data ([#158](https://github.com/Fastploy/fastploy/issues/158)) ([9430022](https://github.com/Fastploy/fastploy/commit/94300226a607605e8246045305aa0bd3d71ba938))

## [0.79.0](https://github.com/Fastploy/fastploy/compare/v0.78.0...v0.79.0) (2026-12-16)

### Features

* **ui:** the redesign's shell — sidebar, rail, top bar and palette ([#157](https://github.com/Fastploy/fastploy/issues/157)) ([3c51563](https://github.com/Fastploy/fastploy/commit/3c51563f728526ef23dd4fb7c0dcf30416caa07e))

## [0.78.0](https://github.com/Fastploy/fastploy/compare/v0.77.0...v0.78.0) (2026-12-16)

### Features

* **ui:** draw every shared component from the redesign ([#156](https://github.com/Fastploy/fastploy/issues/156)) ([88dfc44](https://github.com/Fastploy/fastploy/commit/88dfc4485609a833981c8efdd97d44a35d4340b2))

## [0.77.0](https://github.com/Fastploy/fastploy/compare/v0.76.0...v0.77.0) (2026-12-16)

### Features

* **ui:** adopt the redesign's design tokens, dark and light ([#155](https://github.com/Fastploy/fastploy/issues/155)) ([a4232af](https://github.com/Fastploy/fastploy/commit/a4232af4d80b4b69a4d48585d0505268f0da59cd))

## [0.76.0](https://github.com/Fastploy/fastploy/compare/v0.75.2...v0.76.0) (2026-12-15)

### Features

* **agent:** support Ubuntu 24.04 and prove each release in a distro matrix ([#154](https://github.com/Fastploy/fastploy/issues/154)) ([5315b85](https://github.com/Fastploy/fastploy/commit/5315b85e87ad715dc25e75774474e10cd94f2d10))

## [0.75.2](https://github.com/Fastploy/fastploy/compare/v0.75.1...v0.75.2) (2026-12-15)

### Bug Fixes

* **deployments:** read Deployment snapshots written before Environment.deployedAt ([#153](https://github.com/Fastploy/fastploy/issues/153)) ([11871c0](https://github.com/Fastploy/fastploy/commit/11871c0d913cd3de82c3d620bed51f4e57303bec))

## [0.75.1](https://github.com/Fastploy/fastploy/compare/v0.75.0...v0.75.1) (2026-12-15)

### Bug Fixes

* **cloudflare:** say to switch on the token permission Cloudflare's consent page starts off ([#152](https://github.com/Fastploy/fastploy/issues/152)) ([b02affe](https://github.com/Fastploy/fastploy/commit/b02affe35535d11361ca972a5031bfc373c5409d))

## [0.75.0](https://github.com/Fastploy/fastploy/compare/v0.74.0...v0.75.0) (2026-12-15)

### Features

* **apps:** filter App settings, one start command, and a Variables table ([#150](https://github.com/Fastploy/fastploy/issues/150)) ([c64d458](https://github.com/Fastploy/fastploy/commit/c64d4584e308cce47022b60df8f04b352153d5d3))

## [0.74.0](https://github.com/Fastploy/fastploy/compare/v0.73.0...v0.74.0) (2026-12-15)

### Features

* **cloudflare:** fix SSL, create R2 keys, purge cache on deploy, show traffic ([#151](https://github.com/Fastploy/fastploy/issues/151)) ([04b9693](https://github.com/Fastploy/fastploy/commit/04b9693b6c2a48f0499ed46abab000062a141fbb))

## [0.73.0](https://github.com/Fastploy/fastploy/compare/v0.72.0...v0.73.0) (2026-12-15)

### Features

* **domains:** add domains by name, a Compute per hostname, and an optional wildcard ([#149](https://github.com/Fastploy/fastploy/issues/149)) ([8dc70a5](https://github.com/Fastploy/fastploy/commit/8dc70a522c4eb1519533fd59dc80429281548ee2))

## [0.72.0](https://github.com/Fastploy/fastploy/compare/v0.71.0...v0.72.0) (2026-12-15)

### Features

* **projects:** create the Project with its first App, add databases in one click, connect a registry in the image picker ([#148](https://github.com/Fastploy/fastploy/issues/148)) ([f031f7c](https://github.com/Fastploy/fastploy/commit/f031f7c0dac25a040ac6db228917dc67488b1af3))

## [0.71.0](https://github.com/Fastploy/fastploy/compare/v0.70.9...v0.71.0) (2026-12-15)

### Features

* **dashboard:** group the sidebar, protect Environments once they hold data, duplicate an Environment ([#147](https://github.com/Fastploy/fastploy/issues/147)) ([4dbb75a](https://github.com/Fastploy/fastploy/commit/4dbb75a542f435b7a422a2a2d427e0a8485f3125))

## [0.70.9](https://github.com/Fastploy/fastploy/compare/v0.70.8...v0.70.9) (2026-12-15)

### Bug Fixes

* **backups:** close a test restore whose task something else stopped ([#145](https://github.com/Fastploy/fastploy/issues/145)) ([8756085](https://github.com/Fastploy/fastploy/commit/8756085d8071926588c971f7128d8963758fa01d))
* **registry:** delete the PostgreSQL images earlier releases left, so collection finishes ([#146](https://github.com/Fastploy/fastploy/issues/146)) ([d388887](https://github.com/Fastploy/fastploy/commit/d388887d0b11c41a8a60d0fd5a3534149f7ed29b))

## [0.70.8](https://github.com/Fastploy/fastploy/compare/v0.70.7...v0.70.8) (2026-12-14)

### Bug Fixes

* **domains:** remove a Compute's Cloudflare address records once it has no entrance ([#144](https://github.com/Fastploy/fastploy/issues/144)) ([302165d](https://github.com/Fastploy/fastploy/commit/302165de5280622fb9a27d9dea78461897c4acff))

## [0.70.7](https://github.com/Fastploy/fastploy/compare/v0.70.6...v0.70.7) (2026-12-13)

### Bug Fixes

* **cli:** make the agent skill and its docs match the platform ([#143](https://github.com/Fastploy/fastploy/issues/143)) ([7e147d4](https://github.com/Fastploy/fastploy/commit/7e147d443de136f407ca0cbaf0014d0e649dac7a))

## [0.70.6](https://github.com/Fastploy/fastploy/compare/v0.70.5...v0.70.6) (2026-12-13)

### Bug Fixes

* **apps:** agree the Replica list with its count, read a Start Running as soon as it is ready, date a Stop ([#142](https://github.com/Fastploy/fastploy/issues/142)) ([8ec896a](https://github.com/Fastploy/fastploy/commit/8ec896af526848cb7c32e34b7dbb704b672fd92a))

## [0.70.5](https://github.com/Fastploy/fastploy/compare/v0.70.4...v0.70.5) (2026-12-13)

### Bug Fixes

* **live:** show Replicas, domains, deploy changes and Backups as soon as the server knows ([#140](https://github.com/Fastploy/fastploy/issues/140)) ([212e2b8](https://github.com/Fastploy/fastploy/commit/212e2b832b8860d14c82177e5d9a15c3b4200ccf))
* **ui:** searchable branch picker, counted save toast, reused-image deploy step, whole database names ([#141](https://github.com/Fastploy/fastploy/issues/141)) ([0ba523a](https://github.com/Fastploy/fastploy/commit/0ba523ac734339d7a6a1e6ed59fee23fcc58b791))

## [0.70.4](https://github.com/Fastploy/fastploy/compare/v0.70.3...v0.70.4) (2026-12-13)

### Bug Fixes

* **backups:** show schedule runs, default restores to a new database, prefill Volume defaults ([#136](https://github.com/Fastploy/fastploy/issues/136)) ([f3abf06](https://github.com/Fastploy/fastploy/commit/f3abf0676d02461f77d464e8941598700e7ac2f0))
* **ui:** one timestamp form, Roll back wording, clear alert subjects, CLI settings page ([#135](https://github.com/Fastploy/fastploy/issues/135)) ([d4c640c](https://github.com/Fastploy/fastploy/commit/d4c640cde7eb40df8ff6792becef2fa3521e58a3))
* **web:** show every timestamp in one format ([#139](https://github.com/Fastploy/fastploy/issues/139)) ([1ae5066](https://github.com/Fastploy/fastploy/commit/1ae5066908ae965844ddc5d2f2dfa077f44b8869))
* **runtime:** spread requests over every Replica, show where each runs, and say when an App is stopped ([#137](https://github.com/Fastploy/fastploy/issues/137)) ([4c7214e](https://github.com/Fastploy/fastploy/commit/4c7214e0f3ccbebb8146f8612e18aa39454d59c9))
* **apps:** polish App source, deploy and domain states from customer QA ([#138](https://github.com/Fastploy/fastploy/issues/138)) ([36afb39](https://github.com/Fastploy/fastploy/commit/36afb397e47781b2454dacabbc5541ef686e2c24))

## [0.70.3](https://github.com/Fastploy/fastploy/compare/v0.70.2...v0.70.3) (2026-12-13)

### Bug Fixes

* **apps:** choose a database's version and size before adding it ([#134](https://github.com/Fastploy/fastploy/issues/134)) ([711b8bd](https://github.com/Fastploy/fastploy/commit/711b8bda4a9eefd44213b14bbab28b36f6a876f5))

## [0.70.2](https://github.com/Fastploy/fastploy/compare/v0.70.1...v0.70.2) (2026-12-13)

### Bug Fixes

* **runtime:** fail a failing Health Check promptly and keep the Deployment's status with its rollout ([#133](https://github.com/Fastploy/fastploy/issues/133)) ([ae8e0ee](https://github.com/Fastploy/fastploy/commit/ae8e0ee481bacfadf4ea1a6bd1b9d04b63438a75))

## [0.70.1](https://github.com/Fastploy/fastploy/compare/v0.70.0...v0.70.1) (2026-12-13)

### Bug Fixes

* **runtime:** say a lost Server's database moves by itself after the lease wait ([#132](https://github.com/Fastploy/fastploy/issues/132)) ([2833251](https://github.com/Fastploy/fastploy/commit/28332511aa88fb2f54df6ece331fe0e31d9f0b74))

## [0.70.0](https://github.com/Fastploy/fastploy/compare/v0.69.3...v0.70.0) (2026-12-13)

### Features

* **backups:** restore a Backup into a new database ([#131](https://github.com/Fastploy/fastploy/issues/131)) ([f872c40](https://github.com/Fastploy/fastploy/commit/f872c40bac1fa05a6dc7fea045d8bc791d897597))

### Bug Fixes

* **backups:** tell a database's two default schedules apart, and deploy a database as it is added ([#125](https://github.com/Fastploy/fastploy/issues/125)) ([3bf3331](https://github.com/Fastploy/fastploy/commit/3bf3331e686132a519c42821da1318142be407df))
* forget a lost or offline Server, and polish the main dashboard path ([#126](https://github.com/Fastploy/fastploy/issues/126)) ([a1a8f61](https://github.com/Fastploy/fastploy/commit/a1a8f61b3f2999c8f0824a63bebffdf2b2a8d6ea))
* **onboarding:** name at sign-up, clear email verification, API keys page, one set of Server requirements ([#127](https://github.com/Fastploy/fastploy/issues/127)) ([3373e30](https://github.com/Fastploy/fastploy/commit/3373e300c22b40f9306b3ed69b28b64074856067))
* **dashboard:** keep Overview, Domains and Alerts fresh; one word per Deployment status; one timestamp format ([#128](https://github.com/Fastploy/fastploy/issues/128)) ([e3e4aa2](https://github.com/Fastploy/fastploy/commit/e3e4aa26e9c8d9ebc4f1c4afb47d455448eba73b))
* **apps:** roll back from the dashboard, word Volume errors, pick a branch and a database version ([#130](https://github.com/Fastploy/fastploy/issues/130)) ([efc5ad4](https://github.com/Fastploy/fastploy/commit/efc5ad4b79bc675fa17f7b787aa82b59cba97f55))
* **runtime:** say why a Replica is not ready at once, keep round-robin across proxy documents, never show a stopped App Live ([#129](https://github.com/Fastploy/fastploy/issues/129)) ([c545e84](https://github.com/Fastploy/fastploy/commit/c545e846a7371cbd45bdcf0c999154642d0c9453))

## [0.69.3](https://github.com/Fastploy/fastploy/compare/v0.69.2...v0.69.3) (2026-12-12)

### Bug Fixes

* **platform:** prune records that grew forever, page on a dead tunnel or full disk, keep App names reachable ([#124](https://github.com/Fastploy/fastploy/issues/124)) ([e328c4d](https://github.com/Fastploy/fastploy/commit/e328c4d1fe6875582d661289fb0dc5804cdbe0e6))

## [0.69.2](https://github.com/Fastploy/fastploy/compare/v0.69.1...v0.69.2) (2026-12-12)

### Bug Fixes

* **proxy:** stop logging every request, and never log query strings ([#123](https://github.com/Fastploy/fastploy/issues/123)) ([d02edf2](https://github.com/Fastploy/fastploy/commit/d02edf20fdb8137481b04fdcca03f4cfe7e365ae))

## [0.69.1](https://github.com/Fastploy/fastploy/compare/v0.69.0...v0.69.1) (2026-12-12)

### Bug Fixes

* **security:** scan each Server at the public address it was enrolled from ([#122](https://github.com/Fastploy/fastploy/issues/122)) ([e792460](https://github.com/Fastploy/fastploy/commit/e79246009da31111200a306d5105f6a6a56dbd6c))

## [0.69.0](https://github.com/Fastploy/fastploy/compare/v0.68.6...v0.69.0) (2026-12-12)

### Features

* **emails:** design every email as a React Email template ([#121](https://github.com/Fastploy/fastploy/issues/121)) ([03eceac](https://github.com/Fastploy/fastploy/commit/03eceacf21f024ff4105269a58f84f202ba20e76))

## [0.68.6](https://github.com/Fastploy/fastploy/compare/v0.68.5...v0.68.6) (2026-12-12)

### Bug Fixes

* **git:** make Git SSH, private-repo errors and new Apps' ports work as documented ([#118](https://github.com/Fastploy/fastploy/issues/118)) ([e2a2543](https://github.com/Fastploy/fastploy/commit/e2a2543adf1631d79e81df0f1cab2ec13f95f661))
* **registries:** pull Fastploy's public images without an Organization's connection ([#119](https://github.com/Fastploy/fastploy/issues/119)) ([a602cd9](https://github.com/Fastploy/fastploy/commit/a602cd91f98898b0621e79da293f391de8688ec4))
* **connections:** fill the Git host by provider, name the Apps using a Git Connection, label secret fields ([#120](https://github.com/Fastploy/fastploy/issues/120)) ([92a0d0e](https://github.com/Fastploy/fastploy/commit/92a0d0ed7f3892a6f687f2199d1f5b20a164b010))

## [0.68.5](https://github.com/Fastploy/fastploy/compare/v0.68.4...v0.68.5) (2026-12-12)

### Bug Fixes

* **backups:** run a Volume schedule through the Volume backup service when backing an App up now ([#117](https://github.com/Fastploy/fastploy/issues/117)) ([ae25170](https://github.com/Fastploy/fastploy/commit/ae25170ffc6222ac9035e3eced0f9e40a6240e2c))

## [0.68.4](https://github.com/Fastploy/fastploy/compare/v0.68.3...v0.68.4) (2026-12-12)

### Bug Fixes

* **cli:** show the Apps fastploy.yaml does not name in fastploy status ([#114](https://github.com/Fastploy/fastploy/issues/114)) ([ae3068b](https://github.com/Fastploy/fastploy/commit/ae3068b9c3d89efcf6aaed41cc433e1e0f019710))
* **changes:** list changed Zeeli Vault values in an App's changes ([#116](https://github.com/Fastploy/fastploy/issues/116)) ([f0c650a](https://github.com/Fastploy/fastploy/commit/f0c650afabe1e8c26cd07b1197b1ab9a67b8c670))
* **backups:** back a database up now on its Volume schedule when it has no other ([#113](https://github.com/Fastploy/fastploy/issues/113)) ([d059c15](https://github.com/Fastploy/fastploy/commit/d059c15341c36b5543e96db72ff75a318f39ba64))

## [0.68.3](https://github.com/Fastploy/fastploy/compare/v0.68.2...v0.68.3) (2026-12-12)

### Bug Fixes

* **agent:** set the firewall's network from the mesh document at start ([#112](https://github.com/Fastploy/fastploy/issues/112)) ([a8c0f2e](https://github.com/Fastploy/fastploy/commit/a8c0f2e812b65d9676809f88e7a6d5c4aa94b3a8))

## [0.68.2](https://github.com/Fastploy/fastploy/compare/v0.68.1...v0.68.2) (2026-12-12)

### Bug Fixes

* **compute:** offer the Server terminal only on Servers whose Agent opens one ([#104](https://github.com/Fastploy/fastploy/issues/104)) ([276c2e6](https://github.com/Fastploy/fastploy/commit/276c2e66ced0241b6b079247a6e1418988cb1d90))
* **cli:** start fastploy.yaml from the folder that holds the app ([#110](https://github.com/Fastploy/fastploy/issues/110)) ([b89d325](https://github.com/Fastploy/fastploy/commit/b89d32598a84984159cb84be069e7f58ab4207f1))
* **jobs:** count a running run's time in its dialog ([#109](https://github.com/Fastploy/fastploy/issues/109)) ([207fe57](https://github.com/Fastploy/fastploy/commit/207fe574909293a8b695a727ebae8ac4ca5484e1))
* **builds:** say Railpack found no app instead of only the exit code ([#111](https://github.com/Fastploy/fastploy/issues/111)) ([dd75002](https://github.com/Fastploy/fastploy/commit/dd75002f28a88bc747104faf6198ca7c49d1f2c3))
* **github:** link an account where the GitHub App is already installed ([#107](https://github.com/Fastploy/fastploy/issues/107)) ([15b295e](https://github.com/Fastploy/fastploy/commit/15b295e5a3811dbf962afd3ea8ee8e9c5fbf880b))
* **agent:** let builds push to the registry on their own Server and non-root Apps listen on low ports ([#108](https://github.com/Fastploy/fastploy/issues/108)) ([220d415](https://github.com/Fastploy/fastploy/commit/220d4152bc8b2163b0e72429e006368ebbc8864c))

## [0.68.1](https://github.com/Fastploy/fastploy/compare/v0.68.0...v0.68.1) (2026-12-12)

### Bug Fixes

* **backups:** keep every role's grants when a PostgreSQL dump restores ([#78](https://github.com/Fastploy/fastploy/issues/78)) ([0d5adcb](https://github.com/Fastploy/fastploy/commit/0d5adcb7da724b474d3b76d9b3f370298282f49a))
* **domains:** reserve a hostname only for a verified domain ([#86](https://github.com/Fastploy/fastploy/issues/86)) ([7d4100a](https://github.com/Fastploy/fastploy/commit/7d4100ab813023152fa7cfac88180be71aa7d4b1))
* **tasks:** never run a one-off task twice after a restart ([#85](https://github.com/Fastploy/fastploy/issues/85)) ([2d2e714](https://github.com/Fastploy/fastploy/commit/2d2e714fd2c3b2015d5a2736ff47b10e8adce98c))
* **deploy:** let the worker reach the Agent gateway the API records ([#89](https://github.com/Fastploy/fastploy/issues/89)) ([11cc161](https://github.com/Fastploy/fastploy/commit/11cc1615ca1bf5e48fb9bb917fefbe76ea11af41))
* **dashboard:** keep typing in the New menu after a click opens a page ([#93](https://github.com/Fastploy/fastploy/issues/93)) ([0dcaf4d](https://github.com/Fastploy/fastploy/commit/0dcaf4de4b0819b979a0376de3a8942da4898595))
* **agent:** free the disk when uninstall erases data ([#88](https://github.com/Fastploy/fastploy/issues/88)) ([7825046](https://github.com/Fastploy/fastploy/commit/7825046bcfcc0d301d22dfb284045274c89c44a0))
* **agent-work:** deliver again when the Agent's open session does not answer ([#90](https://github.com/Fastploy/fastploy/issues/90)) ([a348201](https://github.com/Fastploy/fastploy/commit/a3482017d621ab2a05c5e61e8784cab44e9d9818))
* **variables:** resolve a reference typed with the App's own name ([#94](https://github.com/Fastploy/fastploy/issues/94)) ([b6a3f69](https://github.com/Fastploy/fastploy/commit/b6a3f69c86d765ca3dde511a6e51534e1326122b))
* **databases:** give a Redis URL the default user so every client signs in ([#95](https://github.com/Fastploy/fastploy/issues/95)) ([86cac6f](https://github.com/Fastploy/fastploy/commit/86cac6fe8f139da7defba0e2fc370a1b2fe1e032))
* **jobs:** show a run's output while it runs ([#99](https://github.com/Fastploy/fastploy/issues/99)) ([c8d30c5](https://github.com/Fastploy/fastploy/commit/c8d30c50a0fab3fb81b0456153bfcb6e5a4fef14))
* **apps:** add an image that exposes no port without a port or domain ([#98](https://github.com/Fastploy/fastploy/issues/98)) ([bcb3b84](https://github.com/Fastploy/fastploy/commit/bcb3b841c68ee27844b9348f94e27feceaa9937d))
* **dashboard:** show on the canvas when an App's rollout ends ([#91](https://github.com/Fastploy/fastploy/issues/91)) ([7a57e26](https://github.com/Fastploy/fastploy/commit/7a57e26add2f1f5094ff4b365a3a66a4c9b88508))
* **databases:** let a new database's image copy go before the release's ([#92](https://github.com/Fastploy/fastploy/issues/92)) ([86c315a](https://github.com/Fastploy/fastploy/commit/86c315abe680ec53168131dc5e31c50bdd59b1d2))
* **team:** open the joined Organization's data right after accepting an invitation ([#101](https://github.com/Fastploy/fastploy/issues/101)) ([b157010](https://github.com/Fastploy/fastploy/commit/b157010179c08dbef306621c5f7a59224fe5775f))
* **backups:** show a finished Backup on the Backups page without a reload ([#97](https://github.com/Fastploy/fastploy/issues/97)) ([4268611](https://github.com/Fastploy/fastploy/commit/4268611fe21238e9d46f7d8d4d83aa1bc0daf781))
* **github:** connect an organization's installation for whoever administers its repositories ([#100](https://github.com/Fastploy/fastploy/issues/100)) ([8a95dc6](https://github.com/Fastploy/fastploy/commit/8a95dc61df6b732c172a3227176329873d8bcf3a))
* **alerts:** resolve a deleted App's Alerts and still send their Resolved message ([#102](https://github.com/Fastploy/fastploy/issues/102)) ([1217445](https://github.com/Fastploy/fastploy/commit/121744523f9c6fa3d30927756364db7fea27a7f5))
* **agent:** let a container open as many files as under Docker ([#96](https://github.com/Fastploy/fastploy/issues/96)) ([60ca125](https://github.com/Fastploy/fastploy/commit/60ca125a0e0b663d11486d93c17c2de68252d7d7))
* **dashboard:** state one time for the data a relocated database holds ([#106](https://github.com/Fastploy/fastploy/issues/106)) ([b8aee3d](https://github.com/Fastploy/fastploy/commit/b8aee3ddaf0f33cc61e888c13512826ce3766824))

## [0.68.0](https://github.com/Fastploy/fastploy/compare/v0.67.0...v0.68.0) (2026-12-11)

### Features

* **agent:** restart a Server for its System update ([#8](https://github.com/Fastploy/fastploy/issues/8)) ([84a459b](https://github.com/Fastploy/fastploy/commit/84a459bdd6f4113e6ca8c82e27f3d5faae396823))
* **system-updates:** skip a kernel that did not boot on its Server ([#13](https://github.com/Fastploy/fastploy/issues/13)) ([04103e6](https://github.com/Fastploy/fastploy/commit/04103e61a97416f542178dffa790115a7c0a75ee))
* **jobs:** cancel any run from the dashboard, the API and the CLI ([#74](https://github.com/Fastploy/fastploy/issues/74)) ([2459a73](https://github.com/Fastploy/fastploy/commit/2459a73f11695c9226e0c392d8fb0ca7c23e95a8))
* **builds:** run each image by its digest and give a build only what it needs ([#80](https://github.com/Fastploy/fastploy/issues/80)) ([96fb7d6](https://github.com/Fastploy/fastploy/commit/96fb7d60eb97a4ff0fea8cff1be8beec07e1e6b8))

### Bug Fixes

* **backup-runner:** a MongoDB restore replaces the whole database ([#6](https://github.com/Fastploy/fastploy/issues/6)) ([787d554](https://github.com/Fastploy/fastploy/commit/787d5548b86551ea3e50c9eeef9ac5c15b013be8))
* **backups:** make restores keep every write and never fail for space they free ([#7](https://github.com/Fastploy/fastploy/issues/7)) ([1bd9312](https://github.com/Fastploy/fastploy/commit/1bd93126020f00e02b9f0eb8a7050cb75b5b409c))
* **registry:** log the hourly cleanup it skips while a build runs ([#11](https://github.com/Fastploy/fastploy/issues/11)) ([e189634](https://github.com/Fastploy/fastploy/commit/e189634f89194ec84b7aaa0f34d2f82ff4fff76c))
* **agent:** keep a stopped Replica's last logs, thaw Volumes on shutdown, drain poolers and WAL streams cleanly ([#9](https://github.com/Fastploy/fastploy/issues/9)) ([68af0bf](https://github.com/Fastploy/fastploy/commit/68af0bfb0c0fb2ccb10c5b7a2ed639ee56a0e639))
* **backups:** back every database up by default ([#12](https://github.com/Fastploy/fastploy/issues/12)) ([29f4821](https://github.com/Fastploy/fastploy/commit/29f482148d00546a9342ba88db53b32db943f433))
* **registry:** keep the image a running command or Cron job run uses ([#18](https://github.com/Fastploy/fastploy/issues/18)) ([729889d](https://github.com/Fastploy/fastploy/commit/729889d96ef4115ef740b2d4fe9b263904b84ac1))
* **deployments:** never hold a deploy request while images are copied ([#17](https://github.com/Fastploy/fastploy/issues/17)) ([4086989](https://github.com/Fastploy/fastploy/commit/4086989c419055b5fa8bb53c5cc740d91c52e16e))
* **backups:** a Test restore of a continuous Backup replays its WAL, and the Backups page says up to when ([#16](https://github.com/Fastploy/fastploy/issues/16)) ([efe2f84](https://github.com/Fastploy/fastploy/commit/efe2f8496472f048a191d6f8b051177633b56da0))
* **backup-runner:** prepare MongoDB passwords with SASLprep ([#15](https://github.com/Fastploy/fastploy/issues/15)) ([e8f6697](https://github.com/Fastploy/fastploy/commit/e8f66974cc428fa8bcc14217fffb53f63316896e))
* **apps:** close a public database's public access when its deletion starts ([#19](https://github.com/Fastploy/fastploy/issues/19)) ([27ccbd7](https://github.com/Fastploy/fastploy/commit/27ccbd7fb1191c765bac106ea0681458cce0e299))
* **agent:** return a volume only once the kernel lets go of its loop device ([#22](https://github.com/Fastploy/fastploy/issues/22)) ([f875f31](https://github.com/Fastploy/fastploy/commit/f875f31126f43bf8f8ff122f41b961118af2bc65))
* **deployments:** wait for the image storage to free space before copying ([#20](https://github.com/Fastploy/fastploy/issues/20)) ([ea7b83f](https://github.com/Fastploy/fastploy/commit/ea7b83fb407151e65b582718180b4ec762fb0644))
* **registry:** collect the registry in the background so a Server's other work does not wait ([#23](https://github.com/Fastploy/fastploy/issues/23)) ([657c960](https://github.com/Fastploy/fastploy/commit/657c960ce4f973df5a78afd2676b7edd3b773eaf))
* **agent-work:** send each Server's documents in order, so a removed block leaves its firewall ([#24](https://github.com/Fastploy/fastploy/issues/24)) ([66d0484](https://github.com/Fastploy/fastploy/commit/66d04849d94cf1e2208a102aac1f9531fc88afd8))
* **backups:** never run two WAL streams of one database ([#27](https://github.com/Fastploy/fastploy/issues/27)) ([fea8a41](https://github.com/Fastploy/fastploy/commit/fea8a41fd7262d9b682b3a051791fd5c45fe1ca4))
* **deployments:** say why a Replica can't be placed ([#28](https://github.com/Fastploy/fastploy/issues/28)) ([75f42ef](https://github.com/Fastploy/fastploy/commit/75f42efc9b674eb9ef44a31a51f4e1e611b8a054))
* **agent:** say a Volume that does not fit in sizes people read ([#26](https://github.com/Fastploy/fastploy/issues/26)) ([142da6e](https://github.com/Fastploy/fastploy/commit/142da6e3669f9a66b45a46cf42ae078e6c4ad1f1))
* **agent:** clear a leftover freeze unit and give poolers their full stop time ([#29](https://github.com/Fastploy/fastploy/issues/29)) ([be4c67a](https://github.com/Fastploy/fastploy/commit/be4c67a2891cd39aa5d720abfc4510d108115d30))
* **backups:** give a new Volume its default Volume Backup at once ([#31](https://github.com/Fastploy/fastploy/issues/31)) ([da87855](https://github.com/Fastploy/fastploy/commit/da87855c689181179d9709598afa63f387f10d39))
* **deployments:** put a rollout's plain cause first and keep two tests off the clock ([#32](https://github.com/Fastploy/fastploy/issues/32)) ([9e67e8c](https://github.com/Fastploy/fastploy/commit/9e67e8cd9def7db7e79bf6b603406d4d050648fe))
* **compute:** make no cleanup work for a Server still draining ([#33](https://github.com/Fastploy/fastploy/issues/33)) ([6d05f54](https://github.com/Fastploy/fastploy/commit/6d05f54e2d83ba2c5dd0d0ae92aacc7aa707f100))
* **databases:** set a PostgreSQL database's changed password when it deploys ([#30](https://github.com/Fastploy/fastploy/issues/30)) ([d84dce6](https://github.com/Fastploy/fastploy/commit/d84dce6c964736307d80839fbdb57c9697565d5d))
* **volumes:** make a Volume refused for room again once its Server's deletions free it ([#34](https://github.com/Fastploy/fastploy/issues/34)) ([1872043](https://github.com/Fastploy/fastploy/commit/1872043af0c158108c8c930c6c563f23a02e6fd0))
* **databases:** set a MySQL, MariaDB or MongoDB database's changed password when it deploys ([#35](https://github.com/Fastploy/fastploy/issues/35)) ([1ef95a5](https://github.com/Fastploy/fastploy/commit/1ef95a5553093fa4a73ff38dc4867e0a74edfaa5))
* **volumes:** stop failed restore points from filling a Volume's snapshot slots ([#37](https://github.com/Fastploy/fastploy/issues/37)) ([e279350](https://github.com/Fastploy/fastploy/commit/e279350c85d6a2d33e142aa14af75ba12308d29d))
* **volumes:** delete a Volume's image only once nothing mounts it, and again as soon as it is unmounted ([#38](https://github.com/Fastploy/fastploy/issues/38)) ([050a158](https://github.com/Fastploy/fastploy/commit/050a1582fac04dea041866954894a0792a6e3300))
* **server-loss:** bring a lost Server's databases back while the other Servers have room ([#41](https://github.com/Fastploy/fastploy/issues/41)) ([71dd14b](https://github.com/Fastploy/fastploy/commit/71dd14b39a651a1be21b6ae61353e050127eb076))
* **backups:** restore PostgreSQL to the latest data only after it stopped and its WAL is archived ([#43](https://github.com/Fastploy/fastploy/issues/43)) ([58dc8a3](https://github.com/Fastploy/fastploy/commit/58dc8a3d4a8d06e9fd93836317f85c68439aa3f1))
* **deployments:** keep each App's recent Deployment logs and delete older ones ([#40](https://github.com/Fastploy/fastploy/issues/40)) ([e1f325c](https://github.com/Fastploy/fastploy/commit/e1f325c32cfd2dd3a75b8ecfac8b713abf7a0cfa))
* **live-status:** count no Replica on a lost or unreachable Server as ready ([#46](https://github.com/Fastploy/fastploy/issues/46)) ([27bbee0](https://github.com/Fastploy/fastploy/commit/27bbee0036c87ba3f7449243ceac6cb0750bd79c))
* **volumes:** make every image a Server refused for room wait for its deletions ([#45](https://github.com/Fastploy/fastploy/issues/45)) ([422e1e7](https://github.com/Fastploy/fastploy/commit/422e1e78c5cd3e76195bc0cb2dd788601e5f24ba))
* **dashboard:** tell the truth about a lost Server's database, logs and times ([#47](https://github.com/Fastploy/fastploy/issues/47)) ([9a89642](https://github.com/Fastploy/fastploy/commit/9a89642ed883ae7176728465cc5c281727b0c73b))
* **dashboard:** read negated log lines right and restore to the time picked ([#49](https://github.com/Fastploy/fastploy/issues/49)) ([a1ceb11](https://github.com/Fastploy/fastploy/commit/a1ceb114d4d3cabc83e7a6ad94d133f9be9fbb30))
* **volumes:** continue restores, upgrades and Volume moves on the Agent's report ([#50](https://github.com/Fastploy/fastploy/issues/50)) ([8d16861](https://github.com/Fastploy/fastploy/commit/8d16861ae2cd201f9354750b9b6b04fca8f88212))
* **server-loss:** run an App on its returned Server again after a failed restore elsewhere ([#48](https://github.com/Fastploy/fastploy/issues/48)) ([5796c43](https://github.com/Fastploy/fastploy/commit/5796c431bd760edf65bc092b0a02794a3f17ecc1))
* **security:** confirm a Server's firewall and keep applying it until it works ([#51](https://github.com/Fastploy/fastploy/issues/51)) ([c459a60](https://github.com/Fastploy/fastploy/commit/c459a60eee56bc5948a77a83e5ab57bb9338a3bd))
* **backups:** say that a disk filled up instead of calling a Backup damaged ([#52](https://github.com/Fastploy/fastploy/issues/52)) ([bed54dd](https://github.com/Fastploy/fastploy/commit/bed54dd0118c5ace563a3377e5d0a26f30ddd616))
* **compute:** say that a Server's install failed instead of Removing ([#53](https://github.com/Fastploy/fastploy/issues/53)) ([b652e58](https://github.com/Fastploy/fastploy/commit/b652e5876c968e5c519f54b8cc9ff048898753ac))
* **backups:** restore PostgreSQL up to the first WAL segment its archive lacks ([#54](https://github.com/Fastploy/fastploy/issues/54)) ([c486560](https://github.com/Fastploy/fastploy/commit/c486560ac3cd9d6627ff4990ef87b58a98efc2c9))
* **backups:** restore inside a Volume and check its Server's room first ([#55](https://github.com/Fastploy/fastploy/issues/55)) ([f9846a5](https://github.com/Fastploy/fastploy/commit/f9846a5cb72c22debe289b096868ba0107e116a5))
* **agent:** recover a Server whose firewall failed at boot ([#56](https://github.com/Fastploy/fastploy/issues/56)) ([1f06a8b](https://github.com/Fastploy/fastploy/commit/1f06a8b7e5a8c3682e602ee77bba6163de251f0d))
* **volumes:** remove the unfinished images a killed Agent left and count them until then ([#57](https://github.com/Fastploy/fastploy/issues/57)) ([8446793](https://github.com/Fastploy/fastploy/commit/844679399cd488a9dbc55663929f11547229b2bd))
* **terminal:** keep quiet logs open, send keys at once and set the terminal's type ([#58](https://github.com/Fastploy/fastploy/issues/58)) ([d1a2442](https://github.com/Fastploy/fastploy/commit/d1a244214ad9784f297e0aa572d8347039176072))
* **volumes:** hand over prepared downloads behind a link, and let a Server change its role once its data moved ([#60](https://github.com/Fastploy/fastploy/issues/60)) ([e22a421](https://github.com/Fastploy/fastploy/commit/e22a421ea10fd1d5fe691a742a47718e3623af91))
* **backups:** let scheduled Test restores wait for a Server's update instead of failing ([#61](https://github.com/Fastploy/fastploy/issues/61)) ([81ac1b8](https://github.com/Fastploy/fastploy/commit/81ac1b83f4e220a1d951f52be13c5627ea075138))
* **backups:** give a restore the room it needs, however full its Volume is ([#62](https://github.com/Fastploy/fastploy/issues/62)) ([fd2677a](https://github.com/Fastploy/fastploy/commit/fd2677ac1e7ddc7d97269611bf99607ef09a9a80))
* **runtime:** let a Server that joins run every App without a redeploy ([#63](https://github.com/Fastploy/fastploy/issues/63)) ([ee58594](https://github.com/Fastploy/fastploy/commit/ee58594ad809b2fb0edb6d7b529b3e84f51cf086))
* **runtime:** spread an App's Replicas again after a Server joins or returns ([#64](https://github.com/Fastploy/fastploy/issues/64)) ([dbb549e](https://github.com/Fastploy/fastploy/commit/dbb549e82921af2f7aea260fe806267339e2eb0d))
* **compute:** follow a Server's reports at once and check the free space a Volume move needs ([#66](https://github.com/Fastploy/fastploy/issues/66)) ([3baaa95](https://github.com/Fastploy/fastploy/commit/3baaa95fff69748dac0fcefe70797bb198d0a761))
* **agent:** recover from damaged state files and start volume Apps once their filesystem mounts ([#65](https://github.com/Fastploy/fastploy/issues/65)) ([a80ac05](https://github.com/Fastploy/fastploy/commit/a80ac0539d283a5ea420927ebd3726fd18b82d63))
* **volumes:** prepare downloads in the background and wait for a removal's end ([#68](https://github.com/Fastploy/fastploy/issues/68)) ([ced5083](https://github.com/Fastploy/fastploy/commit/ced5083b418cbcbb0a965359caa1f018994a42bc))
* **backups:** relocate idle databases and refuse a restore that can't end before it stops anything ([#59](https://github.com/Fastploy/fastploy/issues/59)) ([4190839](https://github.com/Fastploy/fastploy/commit/4190839907cc87c15d226a8bdf60bb9af73fd534))
* **runtime:** keep a Server's session through long transfers on a slow link ([#67](https://github.com/Fastploy/fastploy/issues/67)) ([8a7240f](https://github.com/Fastploy/fastploy/commit/8a7240f05cfe7e285df383da19aceff0d8391fb5))
* **cli:** work without a repository and end a run with its client ([#71](https://github.com/Fastploy/fastploy/issues/71)) ([88c13d6](https://github.com/Fastploy/fastploy/commit/88c13d611fb0ec59f0cb9e8dc5d6736b00a31671))
* **backups:** keep pooling after a restore and let deleted schedules stay deleted ([#70](https://github.com/Fastploy/fastploy/issues/70)) ([1b15087](https://github.com/Fastploy/fastploy/commit/1b150870e7220cfdd0891f69a068239704e72638))
* **backups:** judge a WAL confirmation by the storage's clock and check an upgrade's room before it stops ([#72](https://github.com/Fastploy/fastploy/issues/72)) ([e2dd64c](https://github.com/Fastploy/fastploy/commit/e2dd64c8be81efb1e5145a6b8bc41c17654bc3e9))
* **backups:** never empty a database its Volume can't fill again ([#69](https://github.com/Fastploy/fastploy/issues/69)) ([1aa0cd6](https://github.com/Fastploy/fastploy/commit/1aa0cd6cff13ddfaf305e14561bfc05748946e2c))
* **api:** end only the connection that sent malformed input ([#75](https://github.com/Fastploy/fastploy/issues/75)) ([105647c](https://github.com/Fastploy/fastploy/commit/105647cac79b113a107853428d394d607a405955))
* **runtime:** take from a Server only what its own Compute holds ([#77](https://github.com/Fastploy/fastploy/issues/77)) ([fa6d942](https://github.com/Fastploy/fastploy/commit/fa6d94205790ce5397f61d027f6036a93eb128cd))
* **backups:** drop a left replication slot only while its schedule can't change ([#76](https://github.com/Fastploy/fastploy/issues/76)) ([0802291](https://github.com/Fastploy/fastploy/commit/08022919c408a7699327273428fcf9bb593599a6))
* ask for the right access, and keep credentials to their host ([#79](https://github.com/Fastploy/fastploy/issues/79)) ([3b803bd](https://github.com/Fastploy/fastploy/commit/3b803bd56c4e3c2eb4cb8feed93a9de3960dc133))
* **backups:** restore databases with SQL and the runner's settings only, and hold the lockdown for containers ([#82](https://github.com/Fastploy/fastploy/issues/82)) ([6396972](https://github.com/Fastploy/fastploy/commit/63969724cb7a178820d0a5d835a5830a3fceeecb))
* **registry:** never end a layer transfer that still moves ([#73](https://github.com/Fastploy/fastploy/issues/73)) ([a6594dd](https://github.com/Fastploy/fastploy/commit/a6594dda55133c94b8a42cee9b13def582f104d8))

