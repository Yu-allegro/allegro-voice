# Third-Party Notices & Licensing

The MIT License in [LICENSE](LICENSE) applies **only** to original source code created for Allegro Voice. The following third-party libraries, SDKs, fonts, and assets are governed by their respective licenses and terms:

## 1. Proprietary SDKs & Game Assets (Excluded from MIT License)

- **Live2D Cubism SDK Core for Web (`app/public/vendor/live2dcubismcore.min.js`)**
  - Copyright © Live2D Inc. All rights reserved.
  - Distributed under the [Live2D Proprietary Software License](https://www.live2d.com/eula/live2d-proprietary-software-license-agreement_en.html). Not open-source; may only be redistributed as part of an application in compliance with Live2D Inc.'s terms.
- **Project SEKAI UI Sprites & Typeface (`app/public/game-ui/*`)**
  - UI sprites (`bg_base_r30_wh.png`, `balloon_talk_direction_wh.png`, `bg_common_ptn_dot_s.png`, `bg_sekai.png`) and chibi character icons (`chibi/chr_1.png`–`chibi/chr_26.png`): Copyright © SEGA / Colorful Palette Inc. / Crypton Future Media, INC.
  - Typeface (`fot-rodinntlgpro-db.otf`): Fontworks Inc. (FOT-RodinNTLGPro-DB).
  - Included solely for personal, non-commercial visual fidelity and educational reference. Commercial redistribution or standalone asset extraction/redistribution is prohibited.

## 2. Open-Source Libraries

- **Tauri 2** (Windows preview) — Apache-2.0 OR MIT
- **rfd** (Windows preview) — MIT License
- **Vue 3** (Studio) — MIT License
- **lucide-vue-next** (Studio) — ISC License, including portions of Feather under MIT
- **unity-rs-core** (Studio) — MIT License
- **PixiJS** (including `@pixi/unsafe-eval`) — MIT License (PixiJS contributors)
- **`@sekai-world/pixi-live2d-display-mulmotion`** — MIT License
- **`adm-zip`** — MIT License
- **`hound`** — Apache-2.0 (WAV audio)
- **`cridecoder`** — MIT License (`seiunx-dev/cridecoder`)

## 3. Community data sources

- [MoeSekai / StarMoe-org](https://github.com/StarMoe-org/moesekai-masterdata-jp) — Japanese master data, version information and the MoeSekai Android resource mirror at `storage-2.pjsk.moe`.
- [Team-Haruki / Haruki Sekai Master](https://github.com/Team-Haruki/haruki-sekai-master) — Japanese master data. [MIT License](https://github.com/Team-Haruki/haruki-sekai-master/blob/main/LICENSE), Copyright (c) 2024 MejiroRina.
- [kotori8823 / sekai-master-db](https://github.com/kotori8823/sekai-master-db) — Japanese master data and version information.

These independent services supply data at runtime. Game content remains subject to its respective rights holders.

## 4. External Runtime Tools

- **FFmpeg** (not bundled in source repository; invoked from the user's system environment or user-specified path) — Licensed under LGPL v2.1+ or GPL v2+ depending on build configuration.
