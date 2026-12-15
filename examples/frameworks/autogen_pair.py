"""Run a LeanLink callback as an AutoGen AgentChat agent."""


async def run_stage(job):
    from autogen_agentchat.agents import BaseChatAgent
    from autogen_agentchat.base import Response
    from autogen_agentchat.messages import TextMessage

    class ReviewAgent(BaseChatAgent):
        @property
        def produced_message_types(self):
            return (TextMessage,)

        async def on_reset(self, cancellation_token):
            pass

        async def on_messages(self, messages, cancellation_token):
            return Response(chat_message=TextMessage(source=self.name, content=await job()))

    agent = ReviewAgent("review", "Review supply and demand")
    result = await agent.run(task="start", output_task_messages=False)
    if len(result.messages) != 1 or result.messages[0].source != agent.name:
        raise RuntimeError("Expected one review response")
    return result.messages[0].content


if __name__ == "__main__":
    from pair_demo import demo
    demo(run_stage, "autogen-agentchat")
