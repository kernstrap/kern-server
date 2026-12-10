#!/bin/sh
# Symbolicate every report on hex that has iOS freeze/crash reports and no readable version yet (or the one given).
# Runs on the Linux box: copies each K-XXXX.diag.json.gz to the build machine, runs symbolicate.py there (Xcode's atos and
# ~/kern-dsyms), and puts K-XXXX.sym.txt back beside the report, where the dashboard shows it.
set -eu
DATA=/mnt/SSDs/stacks/kern-reports/data
HERE=$(dirname "$0")
scp -q "$HERE/symbolicate.py" studio:bin/kern-symbolicate.py
if [ $# -gt 0 ]; then ids="$*"; else
  ids=$(ssh hex "cd $DATA && for f in K-*.diag.json.gz; do [ -e \"\$f\" ] || continue; i=\${f%.diag.json.gz}; [ -e \$i.sym.txt ] || echo \$i; done")
fi
for id in $ids; do
  ssh hex "sudo cat $DATA/$id.diag.json.gz" | ssh studio "cat > /tmp/$id.diag.json.gz && python3 ~/bin/kern-symbolicate.py /tmp/$id.diag.json.gz; rm -f /tmp/$id.diag.json.gz" \
    | ssh hex "sudo tee $DATA/$id.sym.txt >/dev/null"
  echo "symbolicated $id"
done
