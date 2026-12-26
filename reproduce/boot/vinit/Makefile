# vinit — 无 libc 的 freestanding PID 1，按源码注释里的命令静态编译
CC      ?= aarch64-linux-gnu-gcc
CFLAGS  ?= -O2 -static -nostdlib -ffreestanding -no-pie \
           -fno-stack-protector -fno-builtin -Wl,--build-id=none

vinit: vinit.c font8x8.h
	$(CC) $(CFLAGS) -o $@ vinit.c

clean:
	rm -f vinit

.PHONY: clean