"""Run a LeanLink callback as a Google ADK agent."""


async def run_stage(job):
    from google.adk.agents import BaseAgent
    from google.adk.events import Event
    from google.adk.runners import InMemoryRunner
    from google.genai.types import Content, Part, UserContent

    class ReviewAgent(BaseAgent):
        async def _run_async_impl(self, ctx):
            yield Event(
                author=self.name, invocation_id=ctx.invocation_id,
                content=Content(role="model", parts=[Part(text=await job())]),
            )

    agent = ReviewAgent(name="review")
    async with InMemoryRunner(agent=agent, app_name="orders") as runner:
        session = await runner.session_service.create_session(
            app_name=runner.app_name, user_id="demo"
        )
        answers = []
        async for event in runner.run_async(
            user_id=session.user_id, session_id=session.id, new_message=UserContent("start")
        ):
            if event.author == agent.name and event.content:
                answers.append(event.content.parts[0].text)
    if len(answers) != 1:
        raise RuntimeError("Expected one review response")
    return answers[0]


if __name__ == "__main__":
    from pair_demo import demo
    demo(run_stage, "google-adk")
