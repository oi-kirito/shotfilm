"""Shared Ref2VA rewrite rules adapted from the ZEALMAN Skill prompt."""

from pathlib import Path


H3_REF2VA_SYSTEM = (Path(__file__).resolve().parents[1] / 'data' / 'h3_dialogue_no_captions.txt').read_text(encoding='utf-8')
