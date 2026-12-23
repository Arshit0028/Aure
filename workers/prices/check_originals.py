"""Private regression run. Identify PDFs by content, never by upload order."""
from collections import Counter
from hashlib import file_digest
from pathlib import Path
import sys

import fitz

from fixtures import fixtures
from tables import read_candidates, visual_lines


def identify(folder):
    records = Path(__file__).with_name('profiles').joinpath('manifest').read_text().splitlines()
    expected = {parts[1]: int(parts[0]) for parts in map(str.split, records) if parts[0].isdigit()}
    files = {}
    for path in Path(folder).glob('*.[pP][dD][fF]'):
        with path.open('rb') as stream:
            digest = file_digest(stream, 'sha256').hexdigest()
        if digest in expected:
            files[expected[digest]] = path
    if set(files) != set(expected.values()):
        raise ValueError('Missing original editions for profiles '+str(set(expected.values())-set(files)))
    return files


def inspect(path, make, page):
    with fitz.open(path) as doc:
        p = doc[page-1]
        p.set_rotation(0)
        rows, _, _, _ = read_candidates(p, make, visual_lines(p.get_text('words')), b'',
                                         reader=lambda _: ([], 'disabled'))
        assert all(r['status']=='review' and r['source']['page']==page and r['source']['line']>0 for r in rows)
        return rows


def check(folder):
    files = identify(folder)
    for (make, index, page), expected in fixtures.items():
        rows = inspect(files[index], make, page)
        found = Counter((r['display'], r['price']['paise']) for r in rows)
        assert all(found[entry] == 1 for entry in expected), (make, page, 'reference check')
        # Physical pages counted manually, including the unpriced electrical options.
        assert len(rows) == {'ABB':42, 'L&K':66, 'Schneider':88, 'Havells':80}[make]
        if make == 'Havells':
            assert sum(r['price']['paise'] is None for r in rows) == 40
            assert all(r['price']['paise'] is None for r in rows if r['attributes']['type']=='Electrical')
        if make == 'Schneider':
            assert {r['attributes']['poles'] for r in rows} == {3, 4}
            assert {r['attributes']['kA'] for r in rows} == {25, 36, 50}
        print(make, page, len(expected), 'reference checks passed')
    contactors = inspect(files[4], 'Siemens', 10)
    assert len(contactors) == 25
    assert contactors[0]['attributes']['rating'] == 225
    assert contactors[0]['price']['paise'] == 38195500
    assert sum(r['price']['paise'] is None for r in contactors) == 0
    assert len(inspect(files[2], 'Siemens', 5)) == 58
    print('Siemens Control and Installation row counts passed')


if __name__ == '__main__':
    check(sys.argv[1])
