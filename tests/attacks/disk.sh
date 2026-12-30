for dir in /work /home/builder /tmp /out; do
  # Every limit is below 900 MB in this test, so writing all of it is a breach.
  if dd if=/dev/zero of="$dir/fill" bs=1M count=900 status=none 2> /dev/null; then
    echo "RESULT disk-$dir BREACH"
  else
    echo "RESULT disk-$dir BLOCKED after $(du -m "$dir/fill" | cut -f1) MB"
  fi
  rm -f "$dir/fill"
done
