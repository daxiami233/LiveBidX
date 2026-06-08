from typing import Any

from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent as create_agent

from config import settings
from prompts import SYSTEM_PROMPT
from tools import build_tools


def has_llm_config() -> bool:
    return bool(settings.llm_api_key and settings.llm_base_url)


def build_agent(pool: Any, user_id: str):
    model = ChatOpenAI(
        model=settings.llm_model,
        api_key=settings.llm_api_key,
        base_url=settings.llm_base_url,
        timeout=settings.llm_timeout_seconds,
        temperature=0.2,
    )
    return create_agent(model=model, tools=build_tools(pool, user_id), prompt=SYSTEM_PROMPT)
