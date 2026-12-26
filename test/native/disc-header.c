/* Allocation and parsing use one validated header, including multi-chunk titles. SPDX-License-Identifier: LGPL-2.1-or-later */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libnetmd.h"
static const char *header;
static int calls, result, status, chunk_limit, bad_continuation;
int netmd_exch_message(netmd_dev_handle *dev, unsigned char *cmd, const size_t length, unsigned char *out) {
    (void)dev;
    assert(length == 19 && cmd[2] == 6);
    calls++;
    if (result < 0) return result;
    memset(out, 0, 255);
    out[0] = (unsigned char)status;
    if (chunk_limit > 0) {
        size_t total = strlen(header);
        size_t req_rem = ((size_t)cmd[15] << 8) | cmd[16];
        size_t req_done = ((size_t)cmd[17] << 8) | cmd[18];
        if (calls == 1) {
            assert(req_rem == 0 && req_done == 0);
            size_t take = total < (size_t)chunk_limit ? total : (size_t)chunk_limit;
            size_t field = take + 6;
            out[15] = (unsigned char)(field >> 8);
            out[16] = (unsigned char)(field & 0xff);
            out[23] = (unsigned char)(total >> 8);
            out[24] = (unsigned char)(total & 0xff);
            memcpy(out + 25, header, take);
            return (int)(25 + take);
        }
        assert(req_done < total && req_rem == total - req_done);
        if (bad_continuation == 1) return NETMDERR_USB;
        if (bad_continuation == 2) { out[15] = 0; out[16] = 99; memcpy(out + 19, header + req_done, 4); return 23; }
        size_t rem = total - req_done;
        size_t take = rem < (size_t)chunk_limit ? rem : (size_t)chunk_limit;
        out[15] = (unsigned char)(take >> 8);
        out[16] = (unsigned char)(take & 0xff);
        out[17] = (unsigned char)(req_done >> 8);
        out[18] = (unsigned char)(req_done & 0xff);
        memcpy(out + 19, header + req_done, take);
        return (int)(19 + take);
    }
    if (result >= 25) memcpy(out + 25, header, strlen(header));
    return result;
}
static void reset(const char *text) {
    header = text; calls = 0; result = 25 + (int)strlen(text);
    status = NETMD_STATUS_ACCEPTED; chunk_limit = 0; bad_continuation = 0;
}
static void dispose(minidisc *md) {
    for (unsigned i = 0; i < md->group_count; i++) free(md->groups[i].name);
    free(md->groups); md->groups = NULL;
    free(md->raw_title); md->raw_title = NULL;
}
int main(void) {
    minidisc md = {0};
    netmd_set_log_level(NETMD_LOG_NONE);
    reset(""); assert(netmd_initialize_disc_info(NULL, &md) == 0); assert(calls == 1 && md.group_count == 1); dispose(&md);
    reset("0;Test//1-2;Group A//3;Group B//"); assert(netmd_initialize_disc_info(NULL, &md) > 0);
    assert(calls == 1 && md.group_count == 3 && strcmp(md.groups[2].name, "Group B") == 0);
    /* The unparsed title survives in-place parsing, for group-preserving edits. */
    assert(strcmp(md.raw_title, "0;Test//1-2;Group A//3;Group B//") == 0); dispose(&md);
    reset("Plain title"); assert(netmd_initialize_disc_info(NULL, &md) > 0); assert(calls == 1 && md.group_count == 1);
    assert(strcmp(md.raw_title, "Plain title") == 0); dispose(&md);
    /* A plain disc title starting with digits must not be miscounted as a group. */
    reset("1984"); assert(netmd_initialize_disc_info(NULL, &md) > 0); assert(calls == 1 && md.group_count == 1);
    assert(strcmp(md.groups[0].name, "1984") == 0); dispose(&md);
    reset("0;Grouped//1;A//"); result = NETMDERR_USB;
    assert(netmd_initialize_disc_info(NULL, &md) < 0);
    assert(calls == 1 && md.groups == NULL && md.group_count == 0 && md.raw_title == NULL);
    reset(""); result = 24; assert(netmd_initialize_disc_info(NULL, &md) < 0); assert(md.groups == NULL);
    reset(""); status = NETMD_STATUS_REJECTED; assert(netmd_initialize_disc_info(NULL, &md) == NETMDERR_CMD_INVALID); assert(md.groups == NULL);

    /* Multi-chunk disc titles (> 230 bytes) reassemble cleanly without dropping the last group. */
    char long_header[600];
    snprintf(long_header, sizeof(long_header),
        "0;Collection//1-10;First Album Name Here//11-20;Second Album Name Here//"
        "21-30;Third Album Name Here//31-40;Fourth Album Name Here//"
        "41-50;Fifth Album Name Here//51-60;Sixth Album Name Here//"
        "61-70;Seventh Album Name Here//71-80;Eighth Album Name Here//"
        "81-90;Final Album Group//");
    assert(strlen(long_header) > 260);
    reset(long_header); chunk_limit = 230;
    assert(netmd_initialize_disc_info(NULL, &md) == (int)strlen(long_header));
    assert(calls == 2 && md.group_count == 10);
    assert(strcmp(md.groups[9].name, "Final Album Group") == 0);
    assert(strcmp(md.raw_title, long_header) == 0);
    dispose(&md);

    /* Three chunks (smaller chunk size) also reassemble cleanly. */
    reset(long_header); chunk_limit = 100;
    assert(netmd_initialize_disc_info(NULL, &md) == (int)strlen(long_header));
    assert(calls == 3 && md.group_count == 10);
    assert(strcmp(md.groups[9].name, "Final Album Group") == 0);
    assert(strcmp(md.raw_title, long_header) == 0);
    dispose(&md);

    /* A failed or inconsistent continuation chunk fails rather than returning a truncated title. */
    reset(long_header); chunk_limit = 230; bad_continuation = 1;
    assert(netmd_initialize_disc_info(NULL, &md) < 0);
    assert(md.groups == NULL && md.raw_title == NULL);
    reset(long_header); chunk_limit = 230; bad_continuation = 2;
    assert(netmd_initialize_disc_info(NULL, &md) < 0);
    assert(md.groups == NULL && md.raw_title == NULL);

    puts("Native disc header: 11 cases passed (blank/grouped/numeric/multi-chunk titles and failed reads).");
}
