"""Stage a standalone extension's changes in a disposable contrib checkout."""
import re
import subprocess
import sys
from pathlib import Path


def git(*args, data=None):
    return subprocess.check_output(['git', *args], input=data)


def stage(name, head):
    directory = Path('extensions') / name
    readme = directory / 'README.md'
    url = f'https://github.com/keegangeorge/term-llm-{name}'
    text = readme.read_text()
    pin = re.search(re.escape(url) + r'/tree/([a-f0-9]{40})\)', text)
    if not pin:
        sys.exit(f'Missing source revision in {readme}')
    old = pin[1]
    git('merge-base', '--is-ancestor', old, head)
    print(f'{name}: {old[:7]}..{head[:7]}')

    # Keep CI and repository administration out of the installable extension.
    paths = ['--', '.', ':!.github/workflows', ':!.github/scripts']
    changed = git('diff', '--name-only', '--no-renames', '-z', old, head, *paths)
    if not changed:
        print('No extension changes to sync.')
        return False
    for path in changed.rstrip(b'\0').split(b'\0'):
        if not re.fullmatch(rb'README\.md|extension\.yaml|main\.js|style\.css|'
                            rb'\.github/[\w-]+\.png|vendor/[\w.-]+|widget/(\w+\.py|widget\.yaml)', path):
            sys.exit(f'New layout or license change, review manually: {path!r}')
        entry = git('ls-tree', head, '--', path)
        if entry and not entry.startswith(b'100644 blob '):
            sys.exit(f'Only regular, non-executable files can sync: {path!r}')

    patch = git('diff', '--binary', '--no-renames', '--no-ext-diff', old, head, *paths)
    # Contrib ships vendor license notices as .txt so the installer retains them.
    patch = re.sub(rb'(?m)^((?:diff --git |--- |\+\+\+ )[ab]/vendor/\w+\.LICENSE)( [ab]/vendor/\w+\.LICENSE)?$',
                   lambda m: m[1] + b'.txt' + (m[2] + b'.txt' if m[2] else b''), patch)
    git('apply', '--index', f'--directory={directory}', '-', data=patch)
    text = readme.read_text()
    if pin[0] not in text:
        sys.exit('Patch removed the source revision. Review manually.')
    readme.write_text(text.replace(pin[0], pin[0].replace(old, head)))
    git('add', '--', readme)
    git('diff', '--cached', '--check')
    return True


if __name__ == '__main__':
    stage(sys.argv[1], sys.argv[2])
