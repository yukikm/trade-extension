"""Regression checks for the private publication audit, with generated samples only."""
import base64
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import runpy
import sys
from unittest import TestCase, main, mock

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))
audit = runpy.run_path(str(SCRIPTS / 'audit-publication-discussions.py'))
from publication_indicators import indicators


class DiscussionAudit(TestCase):
    def test_invitation_boundaries_use_the_ascii_token_alphabet(self):
        sample = base64.urlsafe_b64encode(bytes(range(32))).decode().rstrip('=')
        for prefix, suffix in (('招待コードは', ''), ('', 'です'), ('招待コードは', 'です')):
            text = prefix + sample + suffix
            self.assertIn('possible_invite_43', indicators(text))
            self.assertIn('possible_invite_43', audit['document_candidates'](text))
        for value in (sample[:-1], 'x' + sample, sample + '0', '_' + sample, sample + '-',
                      'long_' + sample + '_value'):
            self.assertNotIn('possible_invite_43', indicators('招待コードは' + value + 'です'))

    def test_issue_review_and_comments_use_git_invitation_rule(self):
        # Include base64url characters outside the Solana base58 alphabet.
        sample = base64.urlsafe_b64encode(bytes(range(224, 256))).decode().rstrip('=')
        self.assertEqual(len(sample), 43)
        self.assertIn('possible_invite_43', indicators(sample))
        for text in (sample, json.dumps({'code':sample}), 'Bearer ' + sample):
            self.assertIn('possible_invite_43', audit['document_candidates'](text))
        self.assertIn('possible_invite_43', audit['document_candidates']('news_' + sample))
        for token in (sample[:-1], sample + '_', 'x' + sample):
            self.assertNotIn('possible_invite_43', audit['document_candidates'](token))

        pages = {
            'issues?state=all&per_page=100': [
                {'number':1,'title':sample,'body':sample},
                {'number':2,'pull_request':{},'title':'Test','body':json.dumps({'code':sample})},
            ],
            'pulls/2/reviews?per_page=100': [{'body':'Bearer ' + sample}],
            'issues/comments?per_page=100': [{'body':sample}],
            'pulls/comments?per_page=100': [{'body':sample}],
        }
        def fixture(endpoint):
            return pages[endpoint.removeprefix('repos/test/fixture/')]
        output = io.StringIO()
        with mock.patch.dict(audit['main'].__globals__, {'github_pages':fixture}), \
                mock.patch.object(sys,'argv',['audit','test/fixture']), redirect_stdout(output):
            audit['main']()
        self.assertFalse(sample in output.getvalue(), 'The report must contain only aggregate counts')
        result = json.loads(output.getvalue())
        self.assertEqual(result['documents_with_candidate']['possible_invite_43'], 5)
        self.assertEqual(set(result['documents'].values()), {1})


if __name__ == '__main__':
    main()
