# Writes a C program of N small functions and a main that calls them all.
BEGIN {
  n = N ? N : 400
  print "#include <stdio.h>"
  print "#include <string.h>"
  for (i = 0; i < n; i++) {
    printf "struct s%d { int a[%d]; double d; };\n", i, (i % 7) + 2
    printf "static unsigned f%d(unsigned x) {\n  struct s%d s; memset(&s, 0, sizeof s);\n", i, i
    printf "  for (int k = 0; k < %d; k++) { s.a[k %% %d] += (int)(x * %d + k); x ^= x << %d; x ^= x >> %d; }\n", (i % 13) + 3, (i % 7) + 2, i + 1, (i % 5) + 1, (i % 3) + 1
    printf "  s.d = x * 0.5 + %d.25;\n  return x + (unsigned)s.d + (unsigned)s.a[0];\n}\n", i
  }
  print "int main(void) {\n  unsigned x = 1;"
  for (i = 0; i < n; i++) printf "  x = f%d(x);\n", i
  print "  printf(\"compiled %u\\n\", x);\n  return 0;\n}"
}
