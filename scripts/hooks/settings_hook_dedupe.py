"""One registration per hook script in a Claude Code settings.json (#1055).

The installers used to look for their own exact command line. The dashboard
later rewrites that line into its wrapper form, so the next update added the
script a second time and the following boot made the two identical -- every
prompt then ran the hook twice.
"""
import re


def keep_one(groups, script, matcher=None):
    """Remove all but the first command that runs `script` (any command form).

    `groups` is one event's list, edited in place; only groups with `matcher`
    are looked at (None = groups without a matcher). Returns (present, removed).
    """
    pattern = re.compile(r'/' + re.escape(script) + r'(?![\w.])')
    present, removed = False, 0
    for group in list(groups):
        if group.get('matcher') != matcher:
            continue
        kept = []
        for hook in group.get('hooks', []):
            if pattern.search(hook.get('command') or ''):
                if present:
                    removed += 1
                    continue
                present = True
            kept.append(hook)
        if len(kept) != len(group.get('hooks', [])):
            group['hooks'] = kept
            if not kept:
                groups.remove(group)
    return present, removed
