#!/bin/sh
# Downloads the CASTLE benchmark (MIT licensed) at a pinned commit into ./data.
set -eu
cd "$(dirname "$0")"
REV=${CASTLE_REV:-main}
rm -rf data && mkdir -p data
git clone -q https://github.com/CASTLE-Benchmark/CASTLE-Benchmark.git data/CASTLE-Benchmark
git clone -q https://github.com/CASTLE-Benchmark/CASTLE-Source.git data/CASTLE-Source
(cd data/CASTLE-Benchmark && git checkout -q "$REV" && git rev-parse HEAD > ../castle-rev.txt)
# Each test becomes one target file. Same code the paper's LLMs saw.
mkdir -p data/src
cp data/CASTLE-Benchmark/datasets/CASTLE-C250/*.c data/src/
echo "CASTLE at $(cat data/castle-rev.txt): $(ls data/src | wc -l | tr -d ' ') tests"
