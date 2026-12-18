"""Visual protocol tests. The browser independently checks the rendering grammar."""
import json

import pytest

from openrelife.agent_output import presentation, validated_export, validated_visual


def test_visual_envelope_requires_a_grounded_answer_and_preserves_cited_ids():
    ids = [str(1793000000000000 + i) for i in range(600)]
    visual = {'version': 1, 'html': f'<img data-frame="{ids[-2]}" alt="Preview">'}
    answer = f'[Frame](openrelife://frame/{ids[-1]})'
    run = {'state': 'running', 'answer': answer + '\n\n```openrelife-visual\n' + json.dumps(visual),
           'seen': set(ids), 'image_frame_ids': [ids[-3]]}
    assert presentation(run)['answer'] == answer
    assert presentation(run)['visual'] is None
    run['state'] = 'completed'
    assert presentation(run)['visual'] is None
    assert presentation(run | {'answer': run['answer'] + '```'})['visual']['html'] == visual['html']
    run['answer'] += '\n```'
    output = presentation(run, run['image_frame_ids'])
    assert output['answer'] == answer
    assert output['visual']['html'] == visual['html']
    assert output['evidence_frame_ids'][:3] == ids[:-4:-1]
    assert len(set(output['evidence_frame_ids'])) == 500
    assert presentation(run | {'seen': set()})['visual'] is None
    assert presentation(run | {'external': True})['visual'] is None
    assert presentation(run | {'state': 'cancelled'})['visual'] is None
    assert presentation(run | {'answer': '', 'visual': visual})['visual'] is None
    assert presentation(run | {'answer': answer, 'visual': visual})['visual'] == visual


@pytest.mark.parametrize('bad', [
    {'version': True}, {'version': 2}, {'html': 5}, {'html': '  '}, {'html': 'λ' * 12289},
    {'html': '\ud800'}, {'css': 'x' * 8193}, {'js': 'x' * 4097}, {'js': []},
])
def test_bad_visual_keeps_text(bad):
    data = {'version': 1, 'html': '<b>Test</b>'} | bad
    assert validated_visual(data) is None
    result = presentation({'state': 'completed', 'seen': {'1793000000000000'},
                           'answer': 'Answer\n```openrelife-visual\n' + json.dumps(data) + '\n```'})
    assert result['answer'] == 'Answer'
    assert result['visual'] is None


@pytest.mark.parametrize('payload', ['{"version":1,"html":"<p>Chart</p>"}', '{invalid'])
def test_nonfinal_visual_preserves_markdown_and_citations(payload):
    ids = [str(1793000000000000 + i) for i in range(600)]
    block = f'```openrelife-visual\r\n{payload}\r\n```\r\n'
    after = f'[Result](openrelife://frame/{ids[-1]})'
    run = {'state': 'completed', 'seen': set(ids), 'answer': block + after}
    assert presentation(run)['answer'] == after
    assert presentation(run)['evidence_frame_ids'][0] == ids[-1]
    result = presentation(run | {'answer': 'Before\n' + block + after + '\n' + block})
    assert result['answer'] == 'Before\n\n' + after
    assert result['visual'] is None


def test_visual_only_reports_missing_text_without_exporting_an_app_message():
    block = '```openrelife-visual\n{"version":1,"html":"<p>Chart</p>"}\n```'
    run = {'state': 'completed', 'seen': {'1793000000000000'}, 'answer': block}
    assert 'error' not in presentation(run | {'state': 'running'})
    result = presentation(run)
    assert 'without a text answer' in result['error']
    assert result['answer'] == ''
    assert result['visual'] is None


def test_plain_markdown_is_preserved_and_fake_references_do_not_expand_scope():
    answer = 'Example\n```html\n<p>Hi</p>\n```\n[Fake](openrelife://frame/1793000000000001)'
    result = presentation({'state': 'completed', 'seen': {'1793000000000000'}, 'answer': answer})
    assert result == {'answer': answer, 'visual': None, 'evidence_frame_ids': ['1793000000000000']}


def test_custom_source_groups_prioritise_only_observed_ids():
    ids = [str(1793000000000000 + i) for i in range(600)]
    visual = {'version': 1, 'html': f'<button data-frames="{ids[-1]} 1871234567890123 {ids[-2]}">Focus</button>'}
    result = presentation({'state': 'completed', 'seen': set(ids), 'answer': 'Activity', 'visual': visual})
    assert result['evidence_frame_ids'][:2] == ids[:-3:-1]
    assert '1871234567890123' not in result['evidence_frame_ids']


def test_export_priority_cannot_add_unseen_screenshots():
    ids = [str(1793000000000000 + i) for i in range(600)]
    run = {'state': 'completed', 'answer': 'Example', 'seen': set(ids), 'exports': [
        {'action': 'copy', 'target': 'screenshot', 'frame_id': ids[-1]},
        {'action': 'save', 'target': 'screenshot', 'frame_id': '1871234567890123'}]}
    result = presentation(run)
    assert result['evidence_frame_ids'][0] == ids[-1]
    assert len(result['evidence_frame_ids']) == 500
    assert '1871234567890123' not in result['evidence_frame_ids']


@pytest.mark.parametrize('bad', [
    None, [], {}, {'target': 'clipboard'}, {'action': 'read', 'target': 'answer'},
    {'action': 'save', 'target': 'text', 'text': 'é' * 4097},
    {'action': 'save', 'target': 'text', 'text': '\ud800'},
    {'action': 'copy', 'target': 'text', 'text': ''},
    {'action': 'copy', 'target': 'text', 'text': 'a\x00b'},
    {'action': 'copy', 'target': 'text', 'text': 'a\u202eb'},
    {'action': 'copy', 'target': 'text', 'text': False},
    {'action': 'copy', 'target': 'screenshot'},
    {'action': 'copy', 'target': 'screenshot', 'frame_id': 1793000000000000},
    {'action': 'copy', 'target': 'screenshot', 'frame_id': '1793000000000001'},
    {'action': 'save', 'target': 'visual', 'destination': '/tmp/example'},
    {'action': 'save', 'target': 'answer', 'confirm': True},
    {'action': 'copy', 'target': 'answer', 'text': 'override'},
    {'action': 'copy', 'target': 'visual', 'frame_id': '1793000000000000'},
])
def test_export_rejects_unreviewable_or_extra_arguments(bad):
    with pytest.raises(ValueError):
        validated_export(bad, {'1793000000000000'})


def test_export_preserves_exact_utf8_at_byte_limit():
    proposal = {'action': 'save', 'target': 'text', 'text': 'é' * 4096}
    assert validated_export(proposal, set()) == proposal
