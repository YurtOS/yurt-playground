# A BusyBox pipeline over generated text (about 11 MB).
seq 1 200000 | awk '{ printf "%07d lorem ipsum dolor sit amet %d consectetur %d\n", ($1 * 7919) % 1000003, $1 % 97, $1 }' > /tmp/w3.txt
a=$(( $(wc -c < /tmp/w3.txt) ))
b=$(sort /tmp/w3.txt | cut -d' ' -f7 | sort | uniq -c | sort -rn | head -3 | tr -s ' ' | tr '\n' ',')
c=$(grep -c ' 5 consectetur' /tmp/w3.txt)
d=$(sed 's/lorem/LOREM/' /tmp/w3.txt | md5sum | cut -c1-12)
rm -f /tmp/w3.txt
echo "shell $a $c $d $b"
