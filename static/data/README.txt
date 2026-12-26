RxSuite Handwriting Recognition Engines
=======================================

For higher accuracy you may optionally place these two files here:

  hw_cnn_weights.json       (~1.4 MB)  — character CNN
  handwriting_archive.json  (~4 MB)    — base sample archive

These files are NOT included in the public repository.

Without them:
  • Local Tesseract.js OCR still works (bundled under static/vendor/tesseract/)
  • Personal samples from the "Handwriting" tab still work
  • CNN and base archive engines remain disabled

Recommended workflow:
  1. Template Editor → upload prescription image + draw fields
  2. Handwriting tab → draw a few samples of frequently used characters
  3. Prescription tab → touch a field → write with finger/stylus → recognition runs automatically
