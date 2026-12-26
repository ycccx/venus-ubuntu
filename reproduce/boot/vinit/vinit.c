/* vinit.c -- minimal PID 1 for VenusLinux bring-up.  NO libc, raw syscalls.
 *
 * Why: the v39 ring tail says "Kernel panic - not syncing: Attempted to kill
 * init! exitcode=0x0000000b", i.e. PID 1 died of SIGSEGV.  The busybox we ship
 * runs fine under qemu-aarch64 on the build VM, so the binary is not the
 * obvious culprit and we cannot see inside userspace.  This init replaces the
 * shell script with the smallest possible aarch64 ELF (no libc, no dynamic
 * loader, no /bin/sh) and writes ONE kmsg line per step, so the next boot's
 * shim render shows exactly how far userspace got:
 *
 *   VINIT-A entered          <- userspace entry works at all
 *   VINIT-B devtmpfs=<r>
 *   VINIT-C kmsg=<r>
 *   VINIT-D proc=<r> sys=<r>
 *   VINIT-E configfs=<r>
 *   VINIT-F gadget dirs
 *   VINIT-G udc=<r>
 *   VINIT-H tty=<fd>
 *   VINIT-I shell spawned
 *   VINIT-HB n=<n>           <- heartbeat, proves PID 1 is still alive
 *
 * v1 (mainline) additions -- the gadget software stack works but the host never
 * sees a device, so the three lines that matter are now:
 *   VINIT-U udc_n=<n> udc_name=<name>   UDCs the kernel registered (v8)
 *   VINIT-F udc=<r>              return value of writing the UDC name
 *   VINIT-G state=<text>         /sys/class/udc/<name>/state verbatim
 *   VINIT-H bound=<text>         read-back of the gadget's UDC file ("" = unbound)
 * "not attached" means the controller/PHY never pulled the bus up; "powered" or
 * "configured" means the kernel side is fine and the problem is host-side.
 *
 * Build: aarch64-linux-gnu-gcc -O2 -static -nostdlib -ffreestanding -no-pie
 *        -fno-stack-protector -fno-builtin -Wl,--build-id=none -o vinit vinit.c
 */

typedef unsigned long u64;
typedef long i64;

#include "font8x8.h"

static long sc6(long n, long a, long b, long c, long d, long e, long f)
{
    register long x8 __asm__("x8") = n;
    register long x0 __asm__("x0") = a;
    register long x1 __asm__("x1") = b;
    register long x2 __asm__("x2") = c;
    register long x3 __asm__("x3") = d;
    register long x4 __asm__("x4") = e;
    register long x5 __asm__("x5") = f;
    __asm__ volatile("svc #0"
                     : "+r"(x0)
                     : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
                     : "memory");
    return x0;
}

#define SYS_write      64
#define SYS_read       63
#define SYS_openat     56
#define SYS_close      57
#define SYS_mkdirat    34
#define SYS_mount      40
#define SYS_nanosleep 101
#define SYS_clone     220
#define SYS_execve    221
#define SYS_dup3       24
#define SYS_getdents64 61
#define SYS_dup3       24
#define SYS_execve    221
#define SYS_mmap       222
#define SYS_wait4      260
#define SYS_socket     198
#define SYS_ioctl      29
#define SYS_setsid     157
#define SYS_reboot     142
#define SYS_chdir      49
#define SYS_pivot_root 41
#define SYS_umount2    39
#define SYS_unlinkat   35
#define SYS_sync       36
#define SYS_exit_group 94

#define AT_FDCWD       (-100)
#define AT_REMOVEDIR   0x200
#define O_RDONLY       0
#define O_WRONLY       1
#define O_RDWR         2
#define O_CREAT        0100
#define O_TRUNC        01000
/* arm64's own value (arch/arm64/include/uapi/asm/fcntl.h).  It is NOT asm-generic's 00200000: on arm64
 * that bit is O_DIRECT, and open(<directory>, O_RDONLY | O_DIRECT) fails with EINVAL.  Measured on the
 * phone on 2026-12-12: with 00200000 find_part() never found userdata and udc_first() returned -22.
 * test_vinit.sh compares this with what the aarch64 tool chain defines. */
#define O_DIRECTORY    0040000
#define SIGCHLD        17

/* mount(2) flags and umount2(2) flags used by the persistent-root path */
#define MS_RDONLY      1
#define MS_NOATIME     1024
#define MS_MOVE        8192
#define MNT_DETACH     2

static long sys_write(int fd, const void *b, unsigned long n)
{
    return sc6(SYS_write, fd, (long)b, (long)n, 0, 0, 0);
}
static long sys_read(int fd, void *b, unsigned long n)
{
    return sc6(SYS_read, fd, (long)b, (long)n, 0, 0, 0);
}
static long sys_openat(int dfd, const char *p, int fl, int mode)
{
    return sc6(SYS_openat, dfd, (long)p, fl, mode, 0, 0);
}
static long sys_close(int fd) { return sc6(SYS_close, fd, 0, 0, 0, 0, 0); }
static long sys_mkdirat(int dfd, const char *p, int mode)
{
    return sc6(SYS_mkdirat, dfd, (long)p, mode, 0, 0, 0);
}
static long sys_mount(const char *s, const char *t, const char *f,
                      unsigned long fl, const void *d)
{
    return sc6(SYS_mount, (long)s, (long)t, (long)f, (long)fl, (long)d, 0);
}
static long sys_nanosleep(const void *req, void *rem)
{
    return sc6(SYS_nanosleep, (long)req, (long)rem, 0, 0, 0, 0);
}
static long sys_clone(unsigned long fl, void *st, int *pt, int *ct,
                      unsigned long tls)
{
    return sc6(SYS_clone, (long)fl, (long)st, (long)pt, (long)ct, (long)tls, 0);
}
static long sys_getdents64(int fd, void *b, unsigned long n)
{
    return sc6(SYS_getdents64, fd, (long)b, (long)n, 0, 0, 0);
}
static long sys_execve(const char *p, char *const *a, char *const *e)
{
    return sc6(SYS_execve, (long)p, (long)a, (long)e, 0, 0, 0);
}
static long sys_dup3(int o, int n, int fl)
{
    return sc6(SYS_dup3, o, n, fl, 0, 0, 0);
}
static long sys_mmap(void *a, unsigned long len, int prot, int fl, int fd, long off)
{
    return sc6(SYS_mmap, (long)a, (long)len, prot, fl, fd, off);
}
static long sys_wait4(int pid, int *st, int opt, void *ru)
{
    return sc6(SYS_wait4, pid, (long)st, opt, (long)ru, 0, 0);
}
static long sys_setsid(void) { return sc6(SYS_setsid, 0, 0, 0, 0, 0, 0); }
static long sys_ioctl3(int fd, unsigned long cmd, unsigned long arg)
{
    return sc6(SYS_ioctl, fd, (long)cmd, (long)arg, 0, 0, 0);
}
static long sys_reboot(int m1, unsigned long m2, unsigned long cmd, void *arg)
{
    return sc6(SYS_reboot, m1, (long)m2, (long)cmd, (long)arg, 0, 0);
}
static long sys_chdir(const char *p)
{
    return sc6(SYS_chdir, (long)p, 0, 0, 0, 0, 0);
}
static long sys_pivot_root(const char *new_root, const char *put_old)
{
    return sc6(SYS_pivot_root, (long)new_root, (long)put_old, 0, 0, 0, 0);
}
static long sys_umount2(const char *p, int fl)
{
    return sc6(SYS_umount2, (long)p, fl, 0, 0, 0, 0);
}
static long sys_rmdir(const char *p)
{
    return sc6(SYS_unlinkat, AT_FDCWD, (long)p, AT_REMOVEDIR, 0, 0, 0);
}
static void sys_sync(void) { sc6(SYS_sync, 0, 0, 0, 0, 0, 0); }
static void sys_exit(int code)
{
    sc6(SYS_exit_group, code, 0, 0, 0, 0, 0);
    for (;;)
        ;
}

static unsigned long slen(const char *s)
{
    unsigned long n = 0;
    while (s[n])
        n++;
    return n;
}

/* ---- kmsg line builder -------------------------------------------------- */
static int kfd = -1;
static int cfd = -1;
static char kb[128];
static int kbi;

static void kreset(void) { kbi = 0; }
static void kputs(const char *s)
{
    while (*s && kbi < 120)
        kb[kbi++] = *s++;
}
static void kdec(long v)
{
    char t[20];
    int i = 0;
    if (v < 0) {
        kputs("-");
        v = -v;
    }
    if (!v) {
        kputs("0");
        return;
    }
    while (v && i < 19) {
        t[i++] = (char)('0' + (v % 10));
        v /= 10;
    }
    while (i && kbi < 120)
        kb[kbi++] = t[--i];
}
static void kflush(void)
{
    if (kbi < 126)
        kb[kbi++] = '\n';
    if (kfd >= 0)
        sys_write(kfd, kb, (unsigned long)kbi);
    else if (cfd >= 0)
        sys_write(cfd, kb, (unsigned long)kbi);
    kbi = 0;
}

/* one-shot helper: klog3("VINIT-B devtmpfs=", value) */
static void klog1(const char *a)
{
    kreset();
    kputs(a);
    kflush();
}
static void klog2(const char *a, long v)
{
    kreset();
    kputs(a);
    kdec(v);
    kflush();
}
static void klog3(const char *a, long v, const char *b, long w)
{
    kreset();
    kputs(a);
    kdec(v);
    kputs(b);
    kdec(w);
    kflush();
}

/* klog2s("VINIT-G state=", text) -- prefix + raw text (already trimmed) */
static void klog2s(const char *a, const char *t)
{
    kreset();
    kputs(a);
    kputs(t);
    kflush();
}

/* Read up to max-1 bytes of a text file into buf, strip trailing whitespace,
 * NUL-terminate.  Returns the length, or the negative errno. */
static long rdtext(const char *path, char *buf, int max)
{
    long fd, r;
    int i;
    fd = sys_openat(AT_FDCWD, path, O_RDONLY, 0);
    if (fd < 0)
        return fd;
    r = sys_read((int)fd, buf, (unsigned long)(max - 1));
    sys_close((int)fd);
    if (r < 0) {
        buf[0] = 0;
        return r;
    }
    for (i = (int)r - 1; i >= 0; i--) {
        if (buf[i] == '\n' || buf[i] == '\r' || buf[i] == ' ')
            buf[i] = 0;
        else
            break;
    }
    if (r == 0)
        buf[0] = 0;
    buf[(int)r] = 0;
    return r;
}

static long wfile(const char *path, const char *val)
{
    long fd = sys_openat(AT_FDCWD, path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) {
        long r = sys_write(fd, val, slen(val));
        sys_close(fd);
        return r < 0 ? r : 0;
    }
    return fd;
}

static long mkdir_p(const char *path)
{
    return sys_mkdirat(AT_FDCWD, path, 0755);
}

/* v21: bring the gadget's network interface up and give it 10.55.0.2/24.
 * Done with raw syscalls on purpose: the rootfs has no working `ip` (Ubuntu
 * Base ships none, and the bundled busybox turned out to be a foreign arch
 * binary), but Ping/apt only need the address to actually exist.
 * Returns the SIOCSIFADDR result: 0 or -EEXIST(-17) means "configured". */
static long net_usb0(void)
{
    struct { char name[16]; unsigned char u[24]; } r;
    long fd, st, fl;
    int i;

    for (i = 0; i < 16; i++)
        r.name[i] = 0;
    r.name[0] = 'u'; r.name[1] = 's'; r.name[2] = 'b'; r.name[3] = '0';

    fd = sc6(SYS_socket, 2 /* AF_INET */, 2 /* SOCK_DGRAM */, 0, 0, 0, 0);
    if (fd < 0)
        return fd;

    for (i = 0; i < 24; i++)
        r.u[i] = 0;
    r.u[0] = 2;                                     /* sin_family = AF_INET */
    r.u[4] = 10; r.u[5] = 55; r.u[6] = 0; r.u[7] = 2;
    st = sc6(SYS_ioctl, fd, 0x8916 /* SIOCSIFADDR */, (long)&r, 0, 0, 0);

    for (i = 0; i < 24; i++)
        r.u[i] = 0;
    r.u[0] = 2;
    r.u[4] = 255; r.u[5] = 255; r.u[6] = 255; r.u[7] = 0;
    sc6(SYS_ioctl, fd, 0x891c /* SIOCSIFNETMASK */, (long)&r, 0, 0, 0);

    for (i = 0; i < 24; i++)
        r.u[i] = 0;
    fl = sc6(SYS_ioctl, fd, 0x8913 /* SIOCGIFFLAGS */, (long)&r, 0, 0, 0);
    if (fl >= 0) {
        r.u[0] = (unsigned char)(r.u[0] | 0x01);    /* IFF_UP */
        sc6(SYS_ioctl, fd, 0x8914 /* SIOCSIFFLAGS */, (long)&r, 0, 0, 0);
    }

    sys_close((int)fd);
    return st;
}

static unsigned rd16(const unsigned char *p)
{
    return (unsigned)p[0] | ((unsigned)p[1] << 8);
}

static void cat3(char *d, const char *a, const char *b, const char *c,
                 unsigned long cap)
{
    unsigned long k = 0;
    while (*a && k + 1 < cap)
        d[k++] = *a++;
    while (*b && k + 1 < cap)
        d[k++] = *b++;
    while (*c && k + 1 < cap)
        d[k++] = *c++;
    d[k] = 0;
}

/* ---- v10: draw the verdict straight into the framebuffer, BIG -----------
 * fbcon only has the built-in 8x16 font, which is unreadable when you
 * photograph a 1080x1920 splash framebuffer with a phone.  So PID 1 mmaps
 * /dev/fb0 and renders the status itself with the 8x8 font at 6x scale
 * (48 px per glyph, ~3x the height of fbcon's text).  Geometry is the
 * simple-framebuffer node from our DTS: 1080x1920, stride 4320, 32bpp
 * a8r8g8b8 (0xAARRGGBB words).
 * This also means the screen can be static: the heartbeat updates these
 * pixels instead of scrolling new log lines, so any single photo is enough. */
#define FB_STRIDE 4320u
#define FB_H      1920u
#define FB_W      1080u
#define FB_SCALE  6

static volatile unsigned int *fbv;

static int fb_open(void)
{
    long fd, p;

    fd = sys_openat(AT_FDCWD, "/dev/fb0", O_RDWR, 0);
    if (fd < 0)
        return (int)fd;
    p = sys_mmap(0, (unsigned long)FB_STRIDE * FB_H,
                 3 /* PROT_READ|PROT_WRITE */, 1 /* MAP_SHARED */, (int)fd, 0);
    sys_close((int)fd);
    if (p < 0 && p > -4096)
        return (int)p;
    fbv = (volatile unsigned int *)(unsigned long)p;
    return 0;
}

static void fb_fill(int x0, int y0, int w, int h, unsigned int c)
{
    int x, y;

    if (!fbv)
        return;
    for (y = y0; y < y0 + h && y < (int)FB_H; y++) {
        volatile unsigned int *row = fbv + (unsigned long)y * (FB_STRIDE / 4u);
        for (x = x0; x < x0 + w && x < (int)FB_W; x++)
            row[x] = c;
    }
}

static void fb_text(int x, int y, const char *s, unsigned int c)
{
    if (!fbv)
        return;
    while (*s) {
        unsigned char ch = (unsigned char)*s++;
        const unsigned char *g;
        int gx, gy, sx, sy;

        if (ch < 32 || ch > 126)
            ch = '?';
        g = font8x8[(int)ch - 32];
        for (gy = 0; gy < 8; gy++) {
            unsigned char bits = g[gy];
            for (gx = 0; gx < 8; gx++) {
                if (!((bits >> (7 - gx)) & 1))
                    continue;
                for (sy = 0; sy < FB_SCALE; sy++) {
                    volatile unsigned int *row =
                        fbv + (unsigned long)(y + gy * FB_SCALE + sy) * (FB_STRIDE / 4u);
                    for (sx = 0; sx < FB_SCALE; sx++)
                        row[x + gx * FB_SCALE + sx] = c;
                }
            }
        }
        x += 8 * FB_SCALE;
    }
}

static unsigned long sa(char *d, unsigned long k, const char *s)
{
    while (*s)
        d[k++] = *s++;
    return k;
}

static unsigned long sd(char *d, unsigned long k, long v)
{
    char t[24];
    unsigned long u;
    int i = 0;

    if (v < 0) {
        d[k++] = '-';
        u = (unsigned long)(-v);
    } else {
        u = (unsigned long)v;
    }
    if (!u) {
        d[k++] = '0';
        return k;
    }
    while (u && i < 23) {
        t[i++] = (char)('0' + (u % 10u));
        u /= 10u;
    }
    while (i)
        d[k++] = t[--i];
    return k;
}

/* persistent-root search, as shown on the panel: mode 0 = not requested,
 * 1 = requested, code = result of the last attempt (0 until one was made) */
static long root_mode;
static long root_code;
static char root_msg[72] = "WAIT PARTITION";
/* the last unsuccessful lookup that was logged.  The lookup is repeated every 5..30 s and says nothing
 * while it fails the same way; a new kind of failure is logged once.  (On 2026-12-12 the phone showed no
 * VINIT-R line at all, and it took a probe on the real kernel to learn that the directory open failed.) */
#define FIND_UNLOGGED   (-32768)
static long find_logged = FIND_UNLOGGED;

/* 5 big lines (+ ROOT when venus.root=disk): UDC <n> <name> / BIND <ret> / ST <state> /
 * BEAT <n> / SHELL <pid> / ROOT <what the persistent-root search is doing> */
static void draw_panel(long beat, long n_udc, const char *udc, long bind,
                       const char *state, const char *bound, long shell)
{
    char ln[64];
    unsigned long k;
    int y = 36;

    (void)bound;
    if (!fbv)
        return;
    fb_fill(0, 0, (int)FB_W, 400, 0xFF000000u);

    k = 0;
    k = sa(ln, k, "UDC ");
    k = sd(ln, k, n_udc);
    k = sa(ln, k, " ");
    k = sa(ln, k, udc);
    ln[k] = 0;
    fb_text(20, y, ln, 0xFFFFFFFFu);
    y += 8 * FB_SCALE + 20;

    k = 0;
    k = sa(ln, k, "BIND ");
    k = sd(ln, k, bind);
    ln[k] = 0;
    fb_text(20, y, ln, bind == 0 ? 0xFF00FF00u : 0xFFFF4040u);
    y += 8 * FB_SCALE + 20;

    k = 0;
    k = sa(ln, k, "ST ");
    k = sa(ln, k, state);
    ln[k] = 0;
    fb_text(20, y, ln, 0xFFFFFF00u);
    y += 8 * FB_SCALE + 20;

    k = 0;
    k = sa(ln, k, "BEAT ");
    k = sd(ln, k, beat);
    ln[k] = 0;
    fb_text(20, y, ln, 0xFF00FFFFu);
    y += 8 * FB_SCALE + 20;

    k = 0;
    k = sa(ln, k, "SHELL ");
    k = sd(ln, k, shell);
    ln[k] = 0;
    fb_text(20, y, ln, shell > 0 ? 0xFF00FF00u : 0xFFFFA000u);
    if (root_mode) {
        y += 8 * FB_SCALE + 20;
        k = 0;
        k = sa(ln, k, "ROOT ");
        k = sa(ln, k, root_msg);
        ln[k] = 0;
        fb_text(20, y, ln, root_code < 0 ? 0xFFFF4040u : 0xFF00FFFFu);
    }
}

/* exact string compare (no libc) */
static int seq(const char *a, const char *b)
{
    while (*a && *a == *b) {
        a++;
        b++;
    }
    return *a == *b;
}

/* ---- v12: a tiny builtin command shell on the ACM tty ------------------
 * busybox `sh -i` died immediately even after the host attached (the banner
 * reappeared once per second), so the channel cannot depend on fork/exec.
 * These commands are implemented with raw syscalls only. */
static int starts(const char *s, const char *p)
{
    while (*p) {
        if (*s != *p)
            return 0;
        s++;
        p++;
    }
    return 1;
}

static const char *skipsp(const char *s)
{
    while (*s == ' ' || *s == '\t')
        s++;
    return s;
}

static void outs(int fd, const char *s)
{
    sys_write(fd, s, slen(s));
}

static void catfile(int fd, const char *path)
{
    char buf[512];
    long r, f = sys_openat(AT_FDCWD, path, O_RDONLY, 0);

    if (f < 0) {
        outs(fd, "open failed\r\n");
        return;
    }
    while ((r = sys_read((int)f, buf, sizeof(buf))) > 0)
        sys_write(fd, buf, (unsigned long)r);
    sys_close((int)f);
    outs(fd, "\r\n");
}

static void listdir(int fd, const char *path)
{
    static unsigned char db[1024];
    long r, f = sys_openat(AT_FDCWD, path, O_RDONLY | O_DIRECTORY, 0);
    long off;

    if (f < 0) {
        outs(fd, "opendir failed\r\n");
        return;
    }
    while ((r = sys_getdents64((int)f, db, sizeof(db))) > 0) {
        off = 0;
        while (off + 20 <= r) {
            unsigned rl = rd16(db + off + 16);      /* struct linux_dirent64: reclen at 16, name at 19 */
            const char *nm = (const char *)(db + off + 19);
            if (rl < 20)
                break;
            if (nm[0] != '.') {
                outs(fd, nm);
                outs(fd, "\r\n");
            }
            off += (long)rl;
        }
    }
    sys_close((int)f);
}

static int desktop_ready(void)
{
    long fd = sys_openat(AT_FDCWD, "/tmp/venus-desktop-ready", O_RDONLY, 0);
    if (fd < 0)
        return 0;
    sys_close((int)fd);
    return 1;
}

static void switch_desktop(int tty)
{
    static char *argv[] = { (char *)"init", (char *)"--system", 0 };
    static char *envp[] = {
        (char *)"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        (char *)"HOME=/root", (char *)"TERM=dumb", 0 };
    long fd = sys_openat(AT_FDCWD, "/mnt/desktop/sbin/init", O_RDONLY, 0);
    if (fd < 0)
        return;
    sys_close((int)fd);
    mkdir_p("/mnt/desktop/oldroot");
    klog1("VINIT-DESKTOP switch start");
    if (sys_chdir("/mnt/desktop") < 0 || sys_pivot_root(".", "oldroot") < 0 ||
        sys_chdir("/") < 0) {
        klog1("VINIT-DESKTOP pivot failed");
        return;
    }
    sys_mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
    sys_mount("proc", "/proc", "proc", 0, 0);
    sys_mount("sysfs", "/sys", "sysfs", 0, 0);
    mkdir_p("/dev/pts");
    sys_mount("devpts", "/dev/pts", "devpts", 0, 0);
    if (tty >= 0) {
        sys_dup3(tty, 0, 0);
        sys_dup3(tty, 1, 0);
        sys_dup3(tty, 2, 0);
    }
    klog1("VINIT-DESKTOP exec systemd");
    sys_execve("/sbin/init", argv, envp);
    klog1("VINIT-DESKTOP exec failed");
}

/* ---- persistent root (venus.root=disk) --------------------------------------
 * The root filesystem is a plain ext4 partition whose GPT name is `linux`
 * (dual-boot layout) or `userdata` (single-system layout).  It is found by the
 * PARTNAME the kernel exports in the partition's uevent, never by a guessed
 * kernel device name, and it must carry /etc/venus-root: a partition that only
 * happens to have the right name (Android's f2fs userdata, an old image) is
 * left alone. */

#ifndef ROOT_MOUNT                  /* the two paths are fixed; overridable for the host-side test */
#define ROOT_MOUNT   "/mnt/root"
#endif
#ifndef BLOCK_CLASS_DIR
#define BLOCK_CLASS_DIR "/sys/class/block"
#endif
#define ROOT_PENDING ROOT_MOUNT "/.venus-boot-pending"

#define ERR_NOT_VENUS    (-1001)   /* mounted, but no /etc/venus-root marker */
#define ERR_NO_INIT      (-1002)   /* marker present, but no /sbin/init */
#define ERR_BOOT_FAILED  (-1003)   /* the previous boot never reached its target */

/* does `text` contain `line` as a whole line (uevent files are "KEY=value\n") */
static int has_line(const char *text, const char *line)
{
    unsigned long n = slen(line);

    while (*text) {
        if (starts(text, line) && (text[n] == '\n' || text[n] == 0))
            return 1;
        while (*text && *text != '\n')
            text++;
        if (*text)
            text++;
    }
    return 0;
}

/* `venus.root=disk` on the kernel command line */
static int cmdline_wants_disk(void)
{
    static char buf[2048];
    const char *p = buf;

    if (rdtext("/proc/cmdline", buf, (int)sizeof(buf)) <= 0)
        return 0;
    while (*p) {
        if (starts(p, "venus.root=disk") && (p[15] == 0 || p[15] == ' '))
            return 1;
        while (*p && *p != ' ')
            p++;
        while (*p == ' ')
            p++;
    }
    return 0;
}

/* Find a partition named `want` and write "/dev/<DEVNAME>" into dev.
 * 1 = found, 0 = no such partition (yet), negative = real error. */
static long find_part(const char *want, char *dev, int cap)
{
    static unsigned char dbuf[4096];
    static char ubuf[2048];
    char path[96], lower[48], upper[48];
    long fd, n, off;
    unsigned i, j, k;

    k = 0;
    k = sa(lower, k, "PARTNAME=");
    k = sa(lower, k, want);
    lower[k] = 0;
    k = 0;
    k = sa(upper, k, "PARTNAME=");
    for (i = 0; want[i] && k + 1 < sizeof(upper); i++)
        upper[k++] = want[i] >= 'a' && want[i] <= 'z' ? (char)(want[i] - 32) : want[i];
    upper[k] = 0;

    fd = sys_openat(AT_FDCWD, BLOCK_CLASS_DIR, O_RDONLY | O_DIRECTORY, 0);
    if (fd < 0)
        return fd;
    for (;;) {
        n = sys_getdents64((int)fd, dbuf, sizeof(dbuf));
        if (n <= 0)
            break;
        off = 0;
        while (off + 20 <= n) {
            const unsigned char *d = dbuf + off;
            unsigned rl = rd16(d + 16);
            const char *nm = (const char *)(d + 19);

            if (rl < 20u)
                break;
            off += (long)rl;
            if (nm[0] == '.')
                continue;
            cat3(path, BLOCK_CLASS_DIR "/", nm, "/uevent", sizeof(path));
            if (rdtext(path, ubuf, (int)sizeof(ubuf)) <= 0)
                continue;
            if (!has_line(ubuf, "DEVTYPE=partition"))
                continue;
            if (!has_line(ubuf, lower) && !has_line(ubuf, upper))
                continue;
            for (i = 0; ubuf[i]; i++) {
                if ((i == 0 || ubuf[i - 1] == '\n') && starts(ubuf + i, "DEVNAME=")) {
                    dev[0] = '/';
                    dev[1] = 'd';
                    dev[2] = 'e';
                    dev[3] = 'v';
                    dev[4] = '/';
                    k = 5;
                    for (j = i + 8; ubuf[j] && ubuf[j] != '\n' && (int)k + 1 < cap; j++)
                        dev[k++] = ubuf[j];
                    dev[k] = 0;
                    sys_close((int)fd);
                    return 1;
                }
            }
        }
    }
    sys_close((int)fd);
    return n;
}

/* Probe the partition read-only (noload: the journal is not replayed), make
 * sure it is ours, then mount it read-write.  0 = ready for the switch. */
static long mount_root(const char *dev, int force)
{
    static char buf[64];
    long fd, r;

    mkdir_p("/mnt");
    mkdir_p(ROOT_MOUNT);
    r = sys_mount(dev, ROOT_MOUNT, "ext4", MS_RDONLY | MS_NOATIME, "noload");
    if (r < 0)
        return r;
    r = rdtext(ROOT_MOUNT "/etc/venus-root", buf, (int)sizeof(buf));
    if (r < 0 || !starts(buf, "venus-linux")) {
        klog2s("VINIT-R marker=", r < 0 ? "<none>" : buf);
        sys_umount2(ROOT_MOUNT, 0);
        return ERR_NOT_VENUS;
    }
    fd = sys_openat(AT_FDCWD, ROOT_MOUNT "/sbin/init", O_RDONLY, 0);
    if (fd < 0) {
        sys_umount2(ROOT_MOUNT, 0);
        return ERR_NO_INIT;
    }
    sys_close((int)fd);
    /* The stamp is written before every switch and removed by the rootfs once
     * its boot has succeeded.  Finding it means the last boot died on the way:
     * stay in RAM mode (the console still works) unless told otherwise. */
    fd = sys_openat(AT_FDCWD, ROOT_PENDING, O_RDONLY, 0);
    if (fd >= 0) {
        sys_close((int)fd);
        if (!force) {
            sys_umount2(ROOT_MOUNT, 0);
            return ERR_BOOT_FAILED;
        }
    }
    sys_umount2(ROOT_MOUNT, 0);
    r = sys_mount(dev, ROOT_MOUNT, "ext4", MS_NOATIME, 0);
    if (r < 0)
        return r;
    if (wfile(ROOT_PENDING, "boot\n") < 0)
        klog1("VINIT-R pending stamp not written");
    sys_sync();
    return 0;
}

/* One round of "find + mount".  Returns 0 when the root is ready for the
 * switch and describes the outcome in root_msg / root_code for the panel. */
static long prepare_root(char *dev, int cap, int force)
{
    long r;
    unsigned long k = 0;

    dev[0] = 0;
    r = find_part("linux", dev, cap);
    if (r <= 0)
        r = find_part("userdata", dev, cap);
    if (r <= 0) {
        root_code = r;
        if (r != find_logged) {
            klog2("VINIT-R find=", r);
            find_logged = r;
        }
        if (r == 0) {
            k = sa(root_msg, k, "WAIT PARTITION");
        } else {
            k = sa(root_msg, k, "SCAN ERR ");
            k = sd(root_msg, k, r);
        }
        root_msg[k] = 0;
        return r;
    }
    find_logged = FIND_UNLOGGED;
    klog2s("VINIT-R dev=", dev);
    r = mount_root(dev, force);
    klog2("VINIT-R mount=", r);
    root_code = r;
    if (r == 0) {
        k = sa(root_msg, k, "FOUND ");
        k = sa(root_msg, k, dev);
        k = sa(root_msg, k, " - SWITCHING");
    } else if (r == ERR_NOT_VENUS) {
        k = sa(root_msg, k, "NOT VENUS ROOT ON ");
        k = sa(root_msg, k, dev);
    } else if (r == ERR_NO_INIT) {
        k = sa(root_msg, k, "NO /SBIN/INIT ON ");
        k = sa(root_msg, k, dev);
    } else if (r == ERR_BOOT_FAILED) {
        k = sa(root_msg, k, "LAST BOOT INCOMPLETE - ROOTGO ON CONSOLE");
    } else {
        k = sa(root_msg, k, "MOUNT ");
        k = sa(root_msg, k, dev);
        k = sa(root_msg, k, " ERR ");
        k = sd(root_msg, k, r);
    }
    root_msg[k] = 0;
    return r;
}

/* Hand PID 1 over to systemd in the persistent root.  The gadget's configfs is
 * moved from the RAM root to <root>/sys/kernel/config once the new /sys is up
 * (it would be hidden underneath otherwise), so USB networking and the serial
 * console survive the switch and the RAM root can be let go of. */
static void switch_to_disk_root(int tty)
{
    static char *argv[] = { (char *)"init", (char *)"--system", 0 };
    static char *envp[] = {
        (char *)"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        (char *)"HOME=/root", (char *)"TERM=linux", 0 };
    long moved;

    mkdir_p(ROOT_MOUNT "/oldroot");
    klog1("VINIT-R switch start");
    if (sys_chdir(ROOT_MOUNT) < 0 || sys_pivot_root(".", "oldroot") < 0 ||
        sys_chdir("/") < 0) {
        klog1("VINIT-R pivot failed");
        return;
    }
    mkdir_p("/dev");
    mkdir_p("/proc");
    mkdir_p("/sys");
    sys_mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
    sys_mount("proc", "/proc", "proc", 0, 0);
    sys_mount("sysfs", "/sys", "sysfs", 0, 0);
    mkdir_p("/dev/pts");
    sys_mount("devpts", "/dev/pts", "devpts", 0, 0);
    moved = sys_mount("/oldroot/dev/conf", "/sys/kernel/config", 0, MS_MOVE, 0);
    klog2("VINIT-R move configfs=", moved);
    if (moved == 0) {
        /* the RAM root is no longer needed: detach it and drop the empty dir */
        klog2("VINIT-R release oldroot=", sys_umount2("/oldroot", MNT_DETACH));
        sys_rmdir("/oldroot");
    } else {
        /* the gadget still lives at /oldroot/dev/conf: leave the RAM root in place */
        klog1("VINIT-R RAM root kept (gadget configfs could not be moved)");
    }
    if (tty >= 0) {
        sys_dup3(tty, 0, 0);
        sys_dup3(tty, 1, 0);
        sys_dup3(tty, 2, 0);
    }
    klog1("VINIT-R exec systemd");
    sys_execve("/sbin/init", argv, envp);
    klog1("VINIT-R exec failed");
}

static void run_cmd(int fd, char *ln)
{
    const char *p = skipsp(ln);
    const char *a;

    if (!*p)
        return;
    if (starts(p, "help")) {
        outs(fd, "help ver cpu mem modules cmdline uptime ls <path> cat <path> echo <text> ubuntu rootgo reboot\r\n");
    } else if (starts(p, "ver")) {
        catfile(fd, "/proc/version");
    } else if (starts(p, "cpu")) {
        catfile(fd, "/proc/cpuinfo");
    } else if (starts(p, "mem")) {
        catfile(fd, "/proc/meminfo");
    } else if (starts(p, "modules")) {
        catfile(fd, "/proc/modules");
    } else if (starts(p, "cmdline")) {
        catfile(fd, "/proc/cmdline");
    } else if (starts(p, "uptime")) {
        catfile(fd, "/proc/uptime");
    } else if (starts(p, "ls")) {
        a = skipsp(p + 2);
        listdir(fd, *a ? a : "/");
    } else if (starts(p, "cat")) {
        a = skipsp(p + 3);
        if (*a)
            catfile(fd, a);
        else
            outs(fd, "cat: need a path\r\n");
    } else if (starts(p, "ubuntu")) {
        static char *argv[] = { (char *)"bash", (char *)"-l", 0 };
        static char *envp[] = {
            (char *)"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            (char *)"HOME=/root", (char *)"TERM=dumb", (char *)"PWD=/", 0 };
        /* v22: do NOT execve bash in place -- that replaces the builtin shell,
         * so any bash crash or hang (a wedged wget, say) takes the whole
         * console with it and PID 1 cannot get it back without a reboot.
         * Fork instead, hand bash its own session + controlling tty (which is
         * what makes the host's Ctrl-C actually reach it), and reap it after.
         * The builtin shell always survives and prints "[bash exited]". */
        long pid = sys_clone(SIGCHLD, 0, 0, 0, 0);

        if (pid == 0) {
            sys_setsid();                       /* new session leader ... */
            sys_ioctl3(fd, 0x540E /* TIOCSCTTY */, 0); /* ... owns this tty */
            sys_dup3(fd, 0, 0);
            sys_dup3(fd, 1, 0);
            sys_dup3(fd, 2, 0);
            sys_execve("/bin/bash", argv, envp);
            outs(fd, "bash exec failed\r\n");
            sys_exit(127);
        } else if (pid > 0) {
            int st = 0;
            outs(fd, "[bash started]\r\n");
            sys_wait4((int)pid, &st, 0, 0);
            outs(fd, "[bash exited -- builtin shell is still here]\r\n");
        } else {
            outs(fd, "fork failed\r\n");
        }
    } else if (starts(p, "rootgo")) {
        /* Only PID 1 can switch the root, so leave it a note; it looks every
         * second.  Forces the switch even if the last boot was left incomplete. */
        if (wfile("/tmp/.rootgo", "1") == 0)
            outs(fd, "switching to the persistent root...\r\n");
        else
            outs(fd, "rootgo: could not signal PID 1\r\n");
    } else if (starts(p, "reboot")) {
        /* v22 escape hatch: if the console ever wedges again we can at least
         * restart the phone over COM instead of a 10-second power hold.
         * Nothing is written to flash -- this just leaves the RAM boot. */
        outs(fd, "rebooting...\r\n");
        sys_reboot(0xfee1dead, 672274793UL /* LINUX_REBOOT_MAGIC2 */,
                   0x01234567UL /* LINUX_REBOOT_CMD_RESTART */, 0);
        outs(fd, "reboot failed\r\n");
    } else if (starts(p, "echo")) {
        outs(fd, skipsp(p + 4));
        outs(fd, "\r\n");
    } else {
        outs(fd, "? unknown\r\n");
    }
}

static void builtin_shell(int fd)
{
    char line[128], b[64];
    int k = 0;
    int errs = 0;

    outs(fd, "VENUS SHELL READY (builtin)\r\nhelp\r\n");
    for (;;) {
        long r = sys_read(fd, b, sizeof(b));
        int i;

        if (r < 0) {
            /* v22: never spin on a dead/again-EAGAIN tty; re-open it after
             * a burst of errors so the console comes back by itself. */
            struct { long s, ns; } t = { 0, 2000000 };
            sys_nanosleep(&t, 0);
            if (++errs > 100) {
                long nf = sys_openat(AT_FDCWD, "/dev/ttyGS0", O_RDWR, 0);
                if (nf >= 0) {
                    sys_close(fd);
                    fd = (int)nf;
                }
                errs = 0;
            }
            continue;
        }
        errs = 0;
        if (r == 0) {
            struct { long s, ns; } t = { 1, 0 };
            sys_nanosleep(&t, 0);
            continue;
        }
        for (i = 0; i < (int)r; i++) {
            char ch = b[i];
            if (ch == '\n' || ch == '\r') {
                line[k] = 0;
                if (k)
                    run_cmd(fd, line);
                k = 0;
            } else if (k < 120) {
                line[k++] = ch;
            }
        }
    }
}

/* v8: the UDC name is not ours to choose -- of_device_make_bus_id() builds it
 * as "%llx.%pOFn" (address . node-name).  Mainline 6.6 names the dwc3 node
 * "usb@a600000", so the UDC is "a600000.usb".  The vendor tree named it
 * "dwc3@a600000", which is where the old hard-coded "a600000.dwc3" came from:
 * writing that name here returns -ENODEV, the gadget never binds, and the host
 * sees no device at all even though /dev/ttyGS0 exists.  So ask the kernel.
 * Returns the name length, 0 if the directory is empty (no UDC registered =
 * the controller never probed), or a negative errno. */
static long udc_first(char *out, unsigned long cap)
{
    static unsigned char dbuf[512];
    long fd, n, off;

    fd = sys_openat(AT_FDCWD, "/sys/class/udc", O_RDONLY | O_DIRECTORY, 0);
    if (fd < 0)
        return fd;
    n = sys_getdents64((int)fd, dbuf, sizeof(dbuf));
    sys_close((int)fd);
    if (n <= 0)
        return n;

    off = 0;
    while (off + 20 <= n) {
        const unsigned char *d = dbuf + off;
        unsigned rl = rd16(d + 16);
        const char *nm = (const char *)(d + 19);
        unsigned k = 0;

        if (rl < 20u)
            break;
        if (nm[0] != '.') {          /* skip "." and ".." */
            while (nm[k] && (unsigned long)k + 1u < cap && k + 19u < rl) {
                out[k] = nm[k];
                k++;
            }
            out[k] = 0;
            return (long)k;
        }
        off += (long)rl;
    }
    return 0;
}

void _start(void)
{
    long r_dev, r_kmsg, r_proc, r_sys, r_cfg, r_link;
    long r_udc = -1, r_state = -1, r_bound = -1, n_udc = 0, r_fb = -1, r_osd = -1, r_net = -1;
    long shell_pid = -1;
    long udhcp_pid = -1, telnetd_pid = -1;
    long disk_mode = 0, switched = 0, force_root = 0, fdreq;
    char root_dev[40];
    char sbuf[48], sbuf2[48], udc[32], spath[64];
    int tty = -1;
    long n = 0;
    struct { long s, ns; } ts;

    sbuf[0] = 0;
    sbuf2[0] = 0;

    cfd = (int)sys_openat(AT_FDCWD, "/dev/console", O_WRONLY, 0);

    r_dev = sys_mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
    if (r_dev < 0)
        mkdir_p("/dev");
    r_dev = sys_mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
    kfd = (int)sys_openat(AT_FDCWD, "/dev/kmsg", O_WRONLY, 0);
    r_kmsg = kfd;

    klog1("VINIT-A entered");
    klog3("VINIT-B devtmpfs=", r_dev, " kmsg=", r_kmsg);

    r_proc = sys_mount("proc", "/proc", "proc", 0, 0);
    r_sys = sys_mount("sysfs", "/sys", "sysfs", 0, 0);
    klog3("VINIT-C proc=", r_proc, " sys=", r_sys);

    mkdir_p("/tmp");
    disk_mode = cmdline_wants_disk();
    root_mode = disk_mode;
    klog2("VINIT-R disk=", disk_mode);

    mkdir_p("/dev/conf");
    r_cfg = sys_mount("configfs", "/dev/conf", "configfs", 0, 0);
    klog2("VINIT-D configfs=", r_cfg);

    if (r_cfg == 0) {
        mkdir_p("/dev/conf/usb_gadget/g1");
        wfile("/dev/conf/usb_gadget/g1/idVendor", "0x18d1");
        wfile("/dev/conf/usb_gadget/g1/idProduct", "0x4ee5");
        /* v20: bcdDevice is part of the key Windows uses for its USB OS-descriptor
         * cache (HKLM\SYSTEM\CurrentControlSet\Control\usbflags\VID+PID+bcdDev,
         * osvc=0 means "no MS descriptor, never ask again").  18D14EE50606 was
         * already cached with osvc=0, so present a new bcdDevice. */
        wfile("/dev/conf/usb_gadget/g1/bcdDevice", "0x0607");
        mkdir_p("/dev/conf/usb_gadget/g1/strings");
        mkdir_p("/dev/conf/usb_gadget/g1/strings/0x409");
        wfile("/dev/conf/usb_gadget/g1/strings/0x409/product", "venus-linux");
        wfile("/dev/conf/usb_gadget/g1/strings/0x409/serialnumber",
              "venus-linux-0607");
        mkdir_p("/dev/conf/usb_gadget/g1/configs");
        mkdir_p("/dev/conf/usb_gadget/g1/configs/c.1");
        mkdir_p("/dev/conf/usb_gadget/g1/functions");
        mkdir_p("/dev/conf/usb_gadget/g1/functions/acm.gs0");
        /* v9: configfs resolves the symlink target with kern_path(), i.e.
         * relative to our CWD, which is "/" for PID 1 -- so the old relative
         * "functions/acm.gs0" became "/functions/acm.gs0" and failed with
         * ENOENT.  The config then had no function at all, which is why the
         * host could not see an ACM interface even when the bind worked.
         * Use the absolute path inside the configfs mount. */
        r_link = sc6(36 /* symlinkat */,
                     (long)"/dev/conf/usb_gadget/g1/functions/acm.gs0", AT_FDCWD,
                     (long)"/dev/conf/usb_gadget/g1/configs/c.1/acm.gs0",
                     0, 0, 0);
        klog2("VINIT-E gadget dirs link=", r_link);

        /* v18: use CDC NCM instead of RNDIS.  RNDIS enumerated but Windows
         * refused to install a driver for our Google VID/PID (code 28).
         * (The shipped usbncm.inf does NOT match the generic CDC class id --
         * that line is commented out -- so v19 adds an OS descriptor below.) */
        mkdir_p("/dev/conf/usb_gadget/g1/functions/ncm.0");
        r_link = sc6(36 /* symlinkat */,
                     (long)"/dev/conf/usb_gadget/g1/functions/ncm.0", AT_FDCWD,
                     (long)"/dev/conf/usb_gadget/g1/configs/c.1/ncm.0",
                     0, 0, 0);
        klog2("VINIT-E ncm link=", r_link);

        /* v19: Microsoft OS 1.0 descriptors.  The inbox usbncm.inf does NOT
         * match the generic CDC class id we expose (its
         * "USB\Class_02&SubClass_0d&Prot_00" line ships commented out); it
         * only matches USB\MS_COMP_WINNCM, which Windows derives from the
         * 8-byte compatible id in the OS descriptor.  Same story for RNDIS
         * (USB\MS_COMP_RNDIS).  So advertise WINNCM on the NCM function. */
        mkdir_p("/dev/conf/usb_gadget/g1/os_desc");
        wfile("/dev/conf/usb_gadget/g1/os_desc/use", "1");
        wfile("/dev/conf/usb_gadget/g1/os_desc/b_vendor_code", "0xcd");
        wfile("/dev/conf/usb_gadget/g1/os_desc/qw_sign", "MSFT100");
        r_osd = wfile("/dev/conf/usb_gadget/g1/functions/ncm.0/os_desc/interface.ncm/compatible_id",
                      "WINNCM");
        klog2("VINIT-E osdesc compat=", r_osd);
        r_link = sc6(36 /* symlinkat */,
                     (long)"/dev/conf/usb_gadget/g1/configs/c.1", AT_FDCWD,
                     (long)"/dev/conf/usb_gadget/g1/os_desc/c.1",
                     0, 0, 0);
        klog2("VINIT-E osdesc link=", r_link);

        /* v8: bind to the UDC the kernel actually registered (see udc_first).
         * n_udc == 0 means no controller probed at all, which is a different
         * failure from "bound to the wrong name". */
        udc[0] = 0;
        n_udc = udc_first(udc, sizeof(udc));
        klog2("VINIT-U udc_n=", n_udc);
        if (n_udc > 0) {
            klog2s("VINIT-U udc_name=", udc);
        } else {
            cat3(udc, "a600000", ".", "usb", sizeof(udc));
            klog2s("VINIT-U fallback=", udc);
        }

        r_udc = wfile("/dev/conf/usb_gadget/g1/UDC", udc);
        klog2("VINIT-F udc=", r_udc);

        /* Where did the controller actually get to? */
        cat3(spath, "/sys/class/udc/", udc, "/state", sizeof(spath));
        r_state = rdtext(spath, sbuf, 40);
        if (r_state < 0)
            klog2("VINIT-G state_err=", r_state);
        else
            klog2s("VINIT-G state=", sbuf);

        /* Read the gadget's UDC file back: empty means the bind did not stick. */
        r_bound = rdtext("/dev/conf/usb_gadget/g1/UDC", sbuf2, 40);
        if (r_bound < 0)
            klog2("VINIT-H bound_err=", r_bound);
        else if (sbuf2[0] == 0)
            klog1("VINIT-H bound=<empty>");
        else
            klog2s("VINIT-H bound=", sbuf2);
    }

    /* v21: usb0 exists once ncm.0 has been bound; give it an address so the
     * Windows side really has a peer to talk to. */
    r_net = net_usb0();
    klog2("VINIT-N usb0=", r_net);

    /* v23: telnetd needs a pty slave.  devtmpfs provides /dev/ptmx, but
     * devpts must be mounted before any session can be allocated. */
    mkdir_p("/dev/pts");
    klog2("VINIT-P devpts=",
          sys_mount("devpts", "/dev/pts", "devpts", 0, 0));

    ts.s = 1;
    ts.ns = 0;
    sys_nanosleep(&ts, 0);

    tty = (int)sys_openat(AT_FDCWD, "/dev/ttyGS0", O_RDWR, 0);
    klog2("VINIT-I ttyGS0=", tty);

    /* v10: take over the top of the screen with big, photo-friendly text. */
    r_fb = fb_open();
    if (r_fb == 0) {
        char g[24];
        long gr = rdtext("/sys/class/graphics/fb0/stride", g, 20);
        if (gr > 0)
            klog2s("VINIT-K stride=", g);
        klog1("VINIT-K fb=0 bigtext");
    } else {
        klog2("VINIT-K fb_err=", r_fb);
    }

    /* v11: do NOT spawn the shell here.  At boot the host is not connected yet,
     * so gserial's read returns EOF and `sh -i` exits immediately -- which is
     * exactly why the port opened but never answered.  Wait until the
     * controller reports "configured" (host attached), then start the shell,
     * and respawn it after it exits so a re-plug recovers without a reboot. */
    for (;;) {
        ts.s = 1;
        ts.ns = 0;
        sys_nanosleep(&ts, 0);
        n++;

        if (disk_mode && !switched) {
            /* Only PID 1 can perform the switch; the console's `rootgo` asks for it.
             * First try at 2 s, then every 5 s while nothing has failed, every 30 s
             * after a failure (a partition that is not ours must not spam the log). */
            fdreq = sys_openat(AT_FDCWD, "/tmp/.rootgo", O_RDONLY, 0);
            if (fdreq >= 0) {
                sys_close((int)fdreq);
                force_root = 1;
                klog1("VINIT-R rootgo requested");
            }
            if (force_root || n == 2 ||
                (n > 2 && (n % 5) == 0 && (root_code >= 0 || (n % 30) == 0))) {
                if (prepare_root(root_dev, (int)sizeof(root_dev), (int)force_root) == 0) {
                    switch_to_disk_root(tty);
                    /* only reached when exec failed; we are then inside the new root */
                    switched = 1;
                    klog1("VINIT-R stopped after failed exec");
                } else {
                    force_root = 0;
                }
            }
        } else if (!disk_mode && (n & 1) == 0 && desktop_ready()) {
            switch_desktop(tty);
        }

        /* v21: retry the usb0 address until it takes (0 or -EEXIST = ok) */
        if (r_net < 0 && r_net != -17) {
            long nr = net_usb0();
            if (nr >= 0 || nr == -17) {
                r_net = nr;
                klog2("VINIT-N usb0_ok=", nr);
            }
        }

        /* v23: once usb0 has an address, start the two host-facing services.
         *   udhcpd  -> hands Windows 10.55.0.1/24 (no gateway!) so we never
         *              need an admin prompt to configure the host adapter.
         *   telnetd -> a real pty-backed bash over TCP, so the console no
         *              longer depends on the fragile serial channel.
         * Restart them every 10s if they die (a bad config file must not turn
         * into a fork storm). */
        if ((r_net == 0 || r_net == -17) && (n % 10) == 0) {
            static char *senvp[] = {
                (char *)"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                (char *)"HOME=/root", 0 };
            if (udhcp_pid <= 0) {
                static char *uargv[] = { (char *)"busybox-arm64", (char *)"udhcpd",
                                         (char *)"-f", (char *)"/etc/udhcpd.conf", 0 };
                long p = sys_clone(SIGCHLD, 0, 0, 0, 0);
                if (p == 0) {
                    sys_setsid();
                    sys_execve("/bin/busybox-arm64", uargv, senvp);
                    sys_exit(1);
                } else if (p > 0) {
                    udhcp_pid = p;
                    klog2("VINIT-S udhcpd pid=", p);
                }
            }
            if (telnetd_pid <= 0) {
                static char *targv[] = { (char *)"busybox-arm64", (char *)"telnetd",
                                         (char *)"-p", (char *)"2323",
                                         (char *)"-l", (char *)"/bin/sh", 0 };
                long p = sys_clone(SIGCHLD, 0, 0, 0, 0);
                if (p == 0) {
                    sys_setsid();
                    sys_execve("/bin/busybox-arm64", targv, senvp);
                    sys_exit(1);
                } else if (p > 0) {
                    telnetd_pid = p;
                    klog2("VINIT-S telnetd pid=", p);
                }
            }
        }

        /* refresh the controller state every second */
        r_state = rdtext(spath, sbuf, 40);

        if (r_state >= 0 && seq(sbuf, "configured")) {
            if (shell_pid <= 0) {
                int fd = (int)sys_openat(AT_FDCWD, "/dev/ttyGS0", O_RDWR, 0);
                if (fd >= 0) {
                    long pid;
                    pid = sys_clone(SIGCHLD, 0, 0, 0, 0);
                    if (pid == 0) {
                        /* v12: run our own shell in the child.  No execve, no
                         * busybox, no controlling-terminal requirement. */
                        builtin_shell(fd);
                    } else {
                        shell_pid = pid;
                        klog2("VINIT-J shell pid=", pid);
                    }
                }
            }
        } else {
            shell_pid = -1;
        }

        /* reap children by identity: a dead service or shell only clears its
         * own slot, so an unrelated exit no longer spawns a duplicate shell. */
        {
            long w = sys_wait4(-1, 0, 1 /* WNOHANG */, 0);
            if (w > 0) {
                if (w == shell_pid)
                    shell_pid = -1;
                if (w == udhcp_pid)
                    udhcp_pid = -1;
                if (w == telnetd_pid)
                    telnetd_pid = -1;
            }
        }

        if (fbv) {
            /* repaint the panel instead of printing, so the screen stays
             * static and any single photo is enough. */
            draw_panel(n, n_udc, udc, r_udc, sbuf, sbuf2, shell_pid);
        } else {
            /* fallback when /dev/fb0 is unavailable: one compact kmsg line
             *   u = UDCs registered, <name> = UDC bound, f = bind return,
             *   s = controller state, b = gadget UDC read-back */
            kreset();
            kputs("HB n=");
            kdec(n);
            kputs(" u=");
            kdec(n_udc);
            kputs(" ");
            kputs(udc);
            kputs(" f=");
            kdec(r_udc);
            kputs(" s=");
            kputs(sbuf);
            kputs(" b=");
            kputs(sbuf2);
            kflush();
        }
    }
}
