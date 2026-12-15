import pytest

from app.services.ark.client import ArkError
from app.services.ark.text import chat


class Client:
    enabled = True
    protocol = 'openai'
    base_url = 'https://api.deepseek.com/v1'

    def __init__(self, response):
        self.response = response
        self.body = None

    async def request(self, *args, **kwargs):
        self.body = kwargs['json_body']
        return self.response


@pytest.mark.asyncio
async def test_deepseek_uses_its_native_thinking_switch():
    client = Client({'choices': [{'message': {'content': 'rain on the umbrella'}}]})
    result = await chat(client, model='deepseek-flash', messages=[], disable_thinking=True)
    assert result.text == 'rain on the umbrella'
    assert client.body['thinking'] == {'type': 'disabled'}
    assert 'chat_template_kwargs' not in client.body


@pytest.mark.asyncio
@pytest.mark.parametrize('response', [None, {'choices': [None]}, {'choices': []}])
async def test_empty_upstream_returns_a_readable_error(response):
    with pytest.raises(ArkError, match='未返回任何内容'):
        await chat(Client(response), model='deepseek-flash', messages=[])
