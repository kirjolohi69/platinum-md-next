/* Full disc erase sends exact 6-byte ERASE complete command and checks reply status. SPDX-License-Identifier: LGPL-2.1-or-later */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "libnetmd.h"
static unsigned char seen[32];
static size_t seen_len;
static int calls, reply_len, reply_status;
int netmd_exch_message(netmd_dev_handle *dev, unsigned char *cmd, const size_t length, unsigned char *out) {
    (void)dev;
    assert(length <= sizeof(seen));
    memcpy(seen, cmd, length);
    seen_len = length;
    calls++;
    if (reply_len <= 0) return reply_len;
    memset(out, 0, 255);
    out[0] = (unsigned char)reply_status;
    return reply_len;
}
int main(void) {
    const unsigned char expected[6] = {0x00, 0x18, 0x40, 0xff, 0x00, 0x00};
    netmd_set_log_level(NETMD_LOG_NONE);

    calls = 0; reply_len = 6; reply_status = NETMD_STATUS_ACCEPTED;
    assert(netmd_erase_disc(NULL) == NETMD_NO_ERROR);
    assert(calls == 1 && seen_len == 6 && memcmp(seen, expected, 6) == 0);

    calls = 0; reply_len = 6; reply_status = NETMD_STATUS_IMPLEMENTED;
    assert(netmd_erase_disc(NULL) == NETMD_NO_ERROR);

    calls = 0; reply_len = 6; reply_status = NETMD_STATUS_REJECTED;
    assert(netmd_erase_disc(NULL) == NETMD_COMMAND_FAILED_REJECTED);

    calls = 0; reply_len = 6; reply_status = NETMD_STATUS_NOT_IMPLEMENTED;
    assert(netmd_erase_disc(NULL) == NETMD_COMMAND_FAILED_NOT_IMPLEMENTED);

    calls = 0; reply_len = NETMDERR_USB;
    assert(netmd_erase_disc(NULL) == NETMD_USB_ERROR);

    puts("Native disc erase: 5 cases passed (exact 6-byte request and reply validation).");
}
