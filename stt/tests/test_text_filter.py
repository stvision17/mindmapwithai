from stt_service.text_filter import clean_segments


def seg(t):
    return {"startMs": 0, "endMs": 900, "text": t}


def test_drops_laughter_only_line():
    assert clean_segments([seg("하하하하하하하하하하하하하하")]) == []


def test_keeps_real_repeats_from_meeting():  # both confirmed by CLOVA, 2026-11-28 meeting
    a = seg("날려주고 그 다음에 얘도 빨간색 빨간색 빨간색 빨간색 빨간색")
    b = seg("알았어 알았어 오토 오토 오토 오토 오토보다도 기능이랑은 연동은 아닌데")
    assert clean_segments([a, b]) == [a, b]


def test_collapses_long_loop_but_keeps_rest():
    out = clean_segments([seg("체크 잇 " * 10 + "고")])
    assert out[0]["text"] == "체크 잇 체크 잇 고"


def test_drops_long_consecutive_duplicate():
    a = {"startMs": 0, "endMs": 900, "text": "바로 멈추는 기능은 없네"}
    b = {"startMs": 1000, "endMs": 1900, "text": "바로 멈추는 기능은 없네"}
    assert clean_segments([a, b]) == [a]


def test_keeps_single_syllable_reply():  # "응" is the meeting's second line: real speech
    assert clean_segments([seg("응"), seg("네")]) == [seg("응"), seg("네")]


def test_keeps_short_duplicate_and_digits():
    a, b = seg("네 맞아요"), seg("네 맞아요")
    assert clean_segments([a, b]) == [a, b]  # ≤ 8 characters: a real repeated reply
    assert clean_segments([seg("예산은 1000000원")])[0]["text"] == "예산은 1000000원"


def test_collapses_char_run_inside_speech():
    assert clean_segments([seg("아아아아아아아 그렇구나")])[0]["text"] == "아아아 그렇구나"


def test_drops_empty_text():
    assert clean_segments([seg("   ")]) == []


def test_keeps_spaced_repeated_replies():  # "네 네 네" is three real answers, not laughter
    assert clean_segments([seg("네 네 네"), seg("응 응 응")]) == [seg("네 네 네"), seg("응 응 응")]
    assert clean_segments([seg("하하하")]) == []
