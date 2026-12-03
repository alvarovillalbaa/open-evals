module.exports = class FixtureJudge {
  id() {
    return "fixture-judge";
  }

  async callApi() {
    return { output: JSON.stringify({ pass: true, score: 0.86, reason: "Synthetic rubric verdict." }) };
  }
};
