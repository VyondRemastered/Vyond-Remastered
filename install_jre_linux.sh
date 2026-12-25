#!/bin/bash
OWNER="VyondRemastered"
REPO="font-libraries"
BRANCH="main"
FOLDER="jre/linux"   # folder path inside the repo
OUT="./"

mkdir -p "$OUT"

curl -s "https://api.github.com/repos/$OWNER/$REPO/git/trees/$BRANCH?recursive=1" \
  | grep -E "\"path\": \"$FOLDER/[^\"]+\"" | cut -d'"' -f4 \
  | while read -r FILE; do
      wget -q -P "$OUT/$(dirname "$FILE")" \
        "https://raw.githubusercontent.com/$OWNER/$REPO/$BRANCH/$FILE"
    done

echo "Done → $OUT"