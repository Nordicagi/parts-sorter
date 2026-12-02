# Parts sorter

Got a pile of Arduino and electronics parts and no idea what they are? Take a photo of each one.
The sorter guesses what each part is, files the photos into folders, and gives you a small web app
on your own PC to browse, fix and organise them.

- **Runs on your own PC, offline.** Your photos never leave your computer.
- **Free AI model:** [CLIP](https://hf.co/Xenova/clip-vit-large-patch14) through
  [Transformers.js](https://huggingface.co/docs/transformers.js). It isn't trained on your parts. It compares each
  photo with the short descriptions in `parts-sorter/labels.txt`, so you change what it knows by editing that file.
- **Only needs Node.js.** No Python, no account, no API key.

## Get started

1. Install [Node.js](https://nodejs.org) (the LTS version).
2. Download this repo (green **Code** button → **Download ZIP**, or `git clone`).
3. In the folder, run:

```powershell
npm install        # once
npm run sort       # sorts the photos in photos-inbox\  (first run downloads the model, ~700 MB)
npm run app        # opens the web app in your browser
```

Put your photos in `photos-inbox\` first. Subfolders are fine, and iPhone `.HEIC` photos are converted automatically.
On Windows you can also double-click `parts-sorter\open-app.cmd` to start the app.

## What you get

Everything is saved in `sorted\` on your PC:

| File | What |
|---|---|
| `sorted\<category>\` | the photos, one folder per part type |
| `sorted\_unsure\` | photos where the AI wasn't sure (check these by hand) |
| `sorted\report.html` | a gallery with the AI's top 3 guesses per photo |
| `sorted\results.csv` | the results as a spreadsheet |
| `sorted\inventory.*`, `boxes.json`, `projects.json` | your part names, quantities, boxes and projects (from the app) |

## In the app

- **Fix a wrong guess:** the photo moves to the right folder and is marked as checked.
- **Boxes and projects:** note which box a part is in, and link parts to your projects.
- **Styles:** pick a look in the **Style** menu. Each file in `parts-sorter\themes\` is one style. Copy one to make your own.
- **Cutout Studio (optional):** cut a part out of its photo onto a clean background, using only the real pixels.
  Run `npm run get-cutout-model` once first (downloads a ~40 MB model; after that it works offline).
  Thin wires and shiny metal are hard; retake those on a plain, matte background.

## Make it yours

This is meant to be built on. Some ideas:

- **Sort other things:** change `labels.txt` to tools, screws, fabric, plants, anything. One line per category.
- **Add a new style** in `parts-sorter\themes\`.
- **Connect it to your own setup:** for example an Arduino button that takes a photo, or a Google Drive folder
  (start the app with `--drive "<your Drive folder>"`; it then renames and sorts photos inside that folder).

## Options

`sort.mjs`: `--move` (move instead of copy), `--threshold 0.2`, `--out <folder>`, `--labels <file>`,
`--model <hf id>`, `--redo` (sort everything again, for example after editing `labels.txt`).
A faster, less accurate model: `--model Xenova/clip-vit-base-patch32`.

`app.mjs`: `--port 3456`, `--out <folder>`, `--drive <folder>`, `--pictures <folder>`, `--no-open`.

## Tips

- One part per photo, plain background, fill the frame.
- The model is bad at reading text, so labels on chips won't help much.
- Missing a category? Add a line to `labels.txt`, or type a new folder name in the app.

Test: `npm test` (uses made-up images only).

## License

MIT, so use it, change it and share it.
