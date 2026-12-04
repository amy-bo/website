# AEP0.2 training: preview (maintainer notes)

The preview is the electroPioreactor assembly guide itself (docs.electropioreactor.org), built from the electroPioreactor repository's `docs/` and `site/` with `site/astro.preview.config.mjs`, and served under `/preview/` (the AEP guide at `/preview/AEP/`). On each AEP page the video slot shows that page's revised training clips: video where a take exists, otherwise interactive 3D, with a switch between them. Which clips go on which page is `data/step-map.json` (in the at-preview build folder), read at build time by `site/integrations/aep02-preview.mjs`.

This folder, `aep02/` (published at `/preview/aep02/`), holds what the clip block loads on demand: `loader.js` (the only script a page references), `clips.js`, `player.html` (the 3D player), `vendor/hls.light.min.js` (hls.js 1.5.20, light build), `data/` and `media/`. Its sources are `site/aep02/` in the guide working copy; the media are copied in by `~/builds/at-preview/package-guide.sh`. Nothing is loaded from other sites.

## Files you change

| File | What it holds |
|---|---|
| `data/training.json` | Chapters, clips and script pages (generated from the training scripts page). |
| `data/manifest.json` | Per clip: the kit parts revision and the video filmed for it. |
| `media/<clip id>/` | The clip's HLS video: `index.m3u8`, its `.ts` segments and `poster.jpg`. |
| `player.html` | The 3D player, copied unchanged from `Training/animations/player.html`. |

## How a clip decides what to show

1. A clip shows its VIDEO by default only when it has a `video` entry and `video.filmedAtPartsRevision` is equal to or greater than `partsRevision`. Both default to 1 when missing.
2. When `partsRevision` is newer than the video, the clip opens in Interactive 3D with the label "Interactive 3D: updated since the video was filmed". The old video stays reachable through the toggle, labelled "Video (filmed before the update)".
3. A clip with no `video` entry, or missing from the manifest, opens in Interactive 3D labelled "Interactive 3D: video coming".
4. A clip with no video and no `anim`, `still` or `model` page shows its script as text, labelled "Video coming".
5. If a video fails to load or play, the clip switches to Interactive 3D (or to the script text) with a short note.
6. A clip where fewer than half of the pages have an `anim` or `still` picture is called "Step by step" instead of "Interactive 3D" in those labels. Pages before a clip's first picture show only the words.
7. Clip ids in the manifest that are not in `training.json` are ignored. Pages with `"private": true` are never shown; a clip whose pages are all private is left out.

## manifest.json format

```json
{
  "kit": "AEP0.2",
  "note": "free text",
  "clips": {
    "5.5": { "partsRevision": 1,
             "video": { "src": "media/5.5/index.m3u8", "poster": "media/5.5/poster.jpg",
                        "filmedAtPartsRevision": 1, "take": "take 5", "duration": 59.76 } },
    "5.3": { "partsRevision": 2, "demonstration": true,
             "video": { "src": "media/5.3/index.m3u8", "poster": "media/5.3/poster.jpg",
                        "filmedAtPartsRevision": 1, "take": "take 1", "duration": 36.04 } }
  }
}
```

`take` and `duration` are for your records; the site does not show them.

## Mark a clip's parts as updated

1. Open `data/manifest.json`.
2. Find the clip (add it under `clips` if it is missing, with `"partsRevision": 1`).
3. Add 1 to its `partsRevision`.
4. Save and upload `data/manifest.json`. The clip now opens in Interactive 3D, and its old video is kept behind the toggle until a new one is filmed.

## Attach a new video to a clip

1. Transcode the recording into the clip's folder (replace `5.8` and the input file name):
   ```sh
   mkdir -p media/5.8
   ffmpeg -i "recording.mov" -vf "scale=-2:720" -c:v libx264 -profile:v high -preset slow -crf 21 \
     -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -c:a aac -b:a 128k -ac 2 \
     -hls_time 6 -hls_playlist_type vod -hls_segment_filename "media/5.8/seg%03d.ts" media/5.8/index.m3u8
   ```
   (`-g 60` assumes 30 fps; use twice the frame rate.)
2. Make the poster from a frame a few seconds in:
   ```sh
   ffmpeg -ss 3 -i "recording.mov" -frames:v 1 -vf "scale=-2:720" -q:v 3 media/5.8/poster.jpg
   ```
3. In `data/manifest.json`, set the clip's `video`: `src`, `poster`, `take`, `duration`, and `filmedAtPartsRevision` equal to the clip's current `partsRevision`.
4. Upload the `media/5.8/` folder first, then `data/manifest.json`.
5. Open the clip's guide page with `#clip-5.8` (for example `/preview/AEP/step-11-ports/#clip-5.8`) and play the video on a phone and a laptop.

## The demonstration flag

`"demonstration": true` on a clip (now 5.3, Fit the anode, red to the tube) adds the line "Demonstration only: no real part has changed. This shows what happens when a part is updated before its video is re-filmed." It is used to show the parts-revision rule on a clip whose parts did not really change.

To remove it:

1. Delete `"demonstration": true` from the clip in `data/manifest.json`.
2. Set the clip's `partsRevision` back to its video's `filmedAtPartsRevision` (or bump `filmedAtPartsRevision` if the video is in fact current).
3. Upload `data/manifest.json`.

## Update the script or the animations

1. Script: regenerate `data/training.json` from the training scripts page and replace the file. Keep `"private": true` on any page that must not be public yet.
2. Animations: copy the new `Training/animations/player.html` over `player.html` unchanged. Never edit it here.
3. Rebuild and upload (see Publishing). The site fetches `data/*.json` without caching, so the change shows on the next page load.

## Publishing

Build and package on the Mac:

```sh
bash ~/builds/at-preview/package-guide.sh
```

It copies `data/step-map.json` and `data/training.site.json` (as `aep02/data/training.json`) from the at-preview folder into `site/aep02/data/`, builds the guide with `astro.preview.config.mjs` into `site/dist-preview/`, and writes the deployable folder `~/builds/at-preview/site2/preview/` (the built guide plus `aep02/`, media included). The manifest's source is `site/aep02/data/manifest.json`; the media's source is `~/builds/at-preview/site/preview/media/<clip id>/`.

"Upload" means: put `site2/preview/` at `public/preview/` on the branch `aep02-training-preview` of the website repository and push that branch. The deploy workflow publishes it to `https://aep02-training-preview.amybo-4p1.pages.dev/preview/`. The host must redirect `/preview/` to `/preview/AEP/` (the build has no page at `/preview/` itself) and send `noindex`; every page also carries `<meta name="robots" content="noindex, nofollow">` and there is no sitemap. That branch is never merged to main, so no video enters main's history.

The guide's steps (`docs/steps/*.md`) and components (`docs/components/*.yaml`) are edited in the electroPioreactor repository as usual; the preview only adds the clip block, the `/preview` base and the asset folder, without changing Docs&I's vendored packages.

Before any video is published, look at a contact sheet of the whole take: no desktop, browser window, network address, typed text or notification on screen. Cut or leave out anything doubtful.

## Local test

```sh
bash ~/builds/at-preview/package-guide.sh
python3 -m http.server 9652 --bind 127.0.0.1 --directory <folder that contains preview/>
```

Then open `http://127.0.0.1:9652/preview/AEP/`. Tests: `~/builds/at-preview/guide-tests/run.mjs`.
