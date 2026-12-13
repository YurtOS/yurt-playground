c=0; while :; do c=$((c+1)); b="sh count=$c pid=$$
"; printf 'HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s' ${#b} "$b" | nc -l -p 8080 >/dev/null; done
