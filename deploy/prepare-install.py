#!/usr/local/bin/python
"""Prepare the installation-state bind, then start the installer as crm."""

import os
import pwd
import stat
import sys


def main() -> None:
    account = pwd.getpwnam("crm")
    descriptor = os.open("/data/deploy", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        current = os.fstat(descriptor)
        mode = stat.S_IMODE(current.st_mode)
        if current.st_uid == 0:
            # Docker creates a missing bind as root. There is no operator
            # ownership to preserve for this directory.
            os.fchown(descriptor, account.pw_uid, account.pw_gid)
            required = stat.S_IRWXU
        elif current.st_uid == account.pw_uid:
            required = stat.S_IRWXU
        else:
            # Keep the host operator as owner when their UID differs from crm.
            # The installer only needs access through its primary group.
            if current.st_gid != account.pw_gid:
                os.fchown(descriptor, -1, account.pw_gid)
            required = stat.S_IRWXG
        if mode & required != required:
            os.fchmod(descriptor, mode | required)
    finally:
        os.close(descriptor)

    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    os.environ["HOME"] = account.pw_dir
    command = sys.argv[1:]
    os.execvp(command[0], command)


if __name__ == "__main__":
    main()
