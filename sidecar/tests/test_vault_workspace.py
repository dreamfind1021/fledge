import pytest

from fledge_sidecar.vault.workspace import (
    derive_workspace, is_valid_workspace, resolve_workspace, suggest_workspace, workspace_taken,
)


@pytest.mark.parametrize("name,expected", [
    ("Team Notes", "team-notes"), ("note-kit-2", "note-kit-2"),
    ("my_project.v2", "my-project-v2"), ("  __Foo__  ", "foo"), ("Foo--Bar", "foo-bar"),
    ("a" * 32, "a" * 32), ("a" * 33, None), ("會議系統", None), ("café", None),
    ("foo@bar", None), ("---", None),
])
def test_derive_workspace(name, expected):
    assert derive_workspace(f"/root/{name}") == expected


@pytest.mark.parametrize("name,ok", [
    ("proj-a", True), ("a", True), ("0x", True), ("a" * 32, True), ("foo-", True), ("a" * 33, False),
    ("-a", False), ("Proj", False), ("proj_a", False), ("proj-a\n", False), ("ｐｒｏｊ", False),
    ("", False), (5, False), (None, False),
])
def test_is_valid_workspace(name, ok):
    assert is_valid_workspace(name) is ok


def test_resolve_uses_the_derived_name():
    assert resolve_workspace("/r/Team Notes", ["/r/Team Notes", "/r/other"], {}) == "team-notes"


def test_resolve_unset_when_not_derivable():
    assert resolve_workspace("/r/會議", ["/r/會議"], {}) is None


def test_two_derived_names_collide_and_both_are_unset():
    paths = ["/a/foo", "/b/foo"]
    assert resolve_workspace("/a/foo", paths, {}) is None
    assert resolve_workspace("/b/foo", paths, {}) is None


def test_manual_beats_a_colliding_derived_name():
    paths, ov = ["/a/x", "/b/foo"], {"/a/x": {"vault_workspace": "foo"}}
    assert resolve_workspace("/a/x", paths, ov) == "foo"
    assert resolve_workspace("/b/foo", paths, ov) is None


def test_duplicate_manual_names_are_both_unset():
    paths = ["/a/x", "/b/y"]
    ov = {"/a/x": {"vault_workspace": "shared"}, "/b/y": {"vault_workspace": "shared"}}
    assert resolve_workspace("/a/x", paths, ov) is None


def test_invalid_manual_does_not_fall_back_to_derived():
    assert resolve_workspace("/a/x", ["/a/x"], {"/a/x": {"vault_workspace": "Bad Name"}}) is None
    assert resolve_workspace("/a/x", ["/a/x"], {"/a/x": {"vault_workspace": 5}}) is None


def test_account_only_override_and_malformed_values_use_derived():
    assert resolve_workspace("/a/x", ["/a/x", "/b/y"], {"/a/x": {"account": "work"}, "/b/y": "oops"}) == "x"


def test_project_missing_from_the_scan_still_counts():
    assert resolve_workspace("/new/zeta", ["/a/x"], {}) == "zeta"


def test_taken_by_another_projects_name_but_not_by_itself():
    paths, ov = ["/a/x", "/b/foo", "/c/z"], {"/c/z": {"vault_workspace": "zed"}}
    assert workspace_taken("/a/x", "foo", paths, ov) is True
    assert workspace_taken("/a/x", "zed", paths, ov) is True
    assert workspace_taken("/a/x", "x", paths, ov) is False
    assert workspace_taken("/b/foo", "foo", paths, ov) is False


def test_suggest_prefers_a_valid_manual_then_derived():
    assert suggest_workspace("/a/x", {"/a/x": {"vault_workspace": "custom"}}) == "custom"
    assert suggest_workspace("/a/Team Notes", {}) == "team-notes"
    assert suggest_workspace("/a/會議", {}) is None
    assert suggest_workspace("/a/x", {"/a/x": {"vault_workspace": "Bad"}}) == "x"


def test_another_projects_invalid_manual_name_does_not_fall_back_to_its_folder_name():
    paths, ov = ["/a/foo", "/b/foo"], {"/b/foo": {"vault_workspace": "Bad Name"}}
    assert resolve_workspace("/a/foo", paths, ov) == "foo"
    assert workspace_taken("/a/foo", "foo", paths, ov) is False


def test_three_projects_with_one_derived_name_are_all_unset():
    paths = ["/a/foo", "/b/foo", "/c/foo"]
    assert [resolve_workspace(p, paths, {}) for p in paths] == [None, None, None]
