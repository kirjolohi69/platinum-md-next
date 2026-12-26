/* A disc title is only written when the old one could be read, with 16-bit lengths. SPDX-License-Identifier: LGPL-2.1-or-later */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "libnetmd.h"
static unsigned char last[2048], write_req[2048];
static size_t write_len;
static int calls, read_calls, read_result, read_status, write_status, read_chunk;
static const char *old_title;
int netmd_exch_message(netmd_dev_handle *dev, unsigned char *cmd, const size_t length, unsigned char *out) {
    (void)dev;
    assert(length <= sizeof(last));
    memcpy(last, cmd, length);
    if (cmd[2] == 0x07) { memcpy(write_req, cmd, length); write_len = length; }
    memset(out, 0, 255);
    calls++;
    if (cmd[2] == 0x06) {
        read_calls++;
        if (read_result < 0) return read_result;
        out[0] = (unsigned char)read_status;
        if (read_chunk > 0) {
            size_t total = strlen(old_title);
            size_t done = ((size_t)cmd[17] << 8) | cmd[18];
            if (read_calls == 1) {
                size_t take = total < (size_t)read_chunk ? total : (size_t)read_chunk;
                out[15] = (unsigned char)((take + 6) >> 8);
                out[16] = (unsigned char)((take + 6) & 0xff);
                out[23] = (unsigned char)(total >> 8);
                out[24] = (unsigned char)(total & 0xff);
                memcpy(out + 25, old_title, take);
                return (int)(25 + take);
            }
            size_t rem = total - done;
            size_t take = rem < (size_t)read_chunk ? rem : (size_t)read_chunk;
            out[15] = (unsigned char)(take >> 8);
            out[16] = (unsigned char)(take & 0xff);
            memcpy(out + 19, old_title + done, take);
            return (int)(19 + take);
        }
        memcpy(out + 25, old_title, strlen(old_title));
        return 25 + (int)strlen(old_title);
    }
    out[0] = (unsigned char)(cmd[2] == 0x07 ? write_status : NETMD_STATUS_ACCEPTED);
    return 10;
}
int main(void) {
    char title[] = "0;New//1-2;A//";
    netmd_set_log_level(NETMD_LOG_NONE);
    write_status = NETMD_STATUS_ACCEPTED;
    /* Hardware report: a busy recorder failed the read. Never write with a guessed length. */
    calls = read_calls = read_chunk = 0; read_result = NETMDERR_USB;
    assert(netmd_set_disc_title(NULL, title, strlen(title)) == NETMD_TITLE_NOT_WRITTEN); assert(calls == 1);
    calls = read_calls = read_chunk = 0; read_result = NETMDERR_TIMEOUT;
    assert(netmd_set_disc_title(NULL, title, strlen(title)) == NETMD_TITLE_NOT_WRITTEN); assert(calls == 1);
    /* The recorder reporting no title still allows a write that replaces 0 bytes. */
    calls = read_calls = read_chunk = 0; read_result = 0; read_status = NETMD_STATUS_REJECTED; old_title = "";
    assert(netmd_set_disc_title(NULL, title, strlen(title)) >= 0); assert(calls == 6 && write_req[19] == 0 && write_req[20] == 0);
    /* A readable title is replaced by exactly its length. */
    calls = read_calls = read_chunk = 0; read_status = NETMD_STATUS_ACCEPTED; old_title = "0;Old title//1-3;A//";
    assert(netmd_set_disc_title(NULL, title, strlen(title)) >= 0); assert(calls == 6);
    assert(write_req[15] == 0 && write_req[16] == strlen(title) &&
           write_req[19] == 0 && write_req[20] == strlen(old_title) &&
           memcmp(write_req + 21, title, strlen(title)) == 0);
    /* Long titles (> 255 bytes) encode 16-bit big-endian lengths for both old and new titles. */
    char long_old[320], long_new[360];
    memset(long_old, 'a', 290); long_old[290] = '\0';
    memset(long_new, 'b', 330); long_new[330] = '\0';
    calls = read_calls = 0; read_chunk = 230; read_result = 0; read_status = NETMD_STATUS_ACCEPTED;
    write_status = NETMD_STATUS_ACCEPTED; old_title = long_old;
    assert(netmd_set_disc_title(NULL, long_new, 330) >= 0);
    assert(read_calls == 2 && calls == 7 && write_len == 21 + 330);
    assert((((size_t)write_req[15] << 8) | write_req[16]) == 330);
    assert((((size_t)write_req[19] << 8) | write_req[20]) == 290);
    assert(memcmp(write_req + 21, long_new, 330) == 0);
    /* Rejected write status is reported as an error. */
    calls = read_calls = read_chunk = 0; read_result = 0; read_status = NETMD_STATUS_ACCEPTED;
    write_status = NETMD_STATUS_REJECTED; old_title = "0;Old//";
    assert(netmd_set_disc_title(NULL, title, strlen(title)) < 0);
    /* Oversized titles (> 1785 bytes) are refused before contacting the recorder. */
    calls = read_calls = 0;
    assert(netmd_set_disc_title(NULL, long_new, 1786) < 0 && calls == 0);
    puts("Native disc title write: 7 cases passed (unreadable/16-bit/rejected/oversized titles).");
}
