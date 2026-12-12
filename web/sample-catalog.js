const catalog = {
  "human": [
    {
      "file": "jumping-jacks.mp4",
      "label": "팔벌려뛰기",
      "url": "https://www.pexels.com/video/woman-doing-jumping-jacks-5025960/"
    },
    {
      "file": "squats.mp4",
      "label": "스쿼트",
      "url": "https://www.pexels.com/video/man-doing-squats-with-kettlebells-5547221/"
    },
    {
      "file": "arm-stretch.mp4",
      "label": "팔 스트레칭",
      "url": "https://www.pexels.com/video/standing-woman-stretching-arms-6446265/"
    }
  ],
  "animal": [
    {
      "file": "dog-walk-close.webm",
      "label": "옆에서 찍은 개 산책",
      "url": "https://www.pexels.com/video/close-up-shot-of-dog-walking-on-the-street-4300700/"
    },
    {
      "file": "cat-walk-close.webm",
      "label": "실내 고양이 전신",
      "url": "https://www.pexels.com/video/a-white-cat-on-the-floor-6864988/"
    },
    {
      "file": "horse-walk.mp4",
      "label": "걷는 말",
      "url": "https://www.pexels.com/video/a-horse-walking-through-a-fenced-in-area-19412130/"
    }
  ],
  "object": [
    {
      "file": "rolling-ball.mp4",
      "label": "굴러가는 농구공",
      "url": "https://www.pexels.com/video/a-ball-spinning-and-rolling-on-the-ground-8337134/"
    },
    {
      "file": "sliding-marker-box.webm",
      "label": "이동하는 표식 상자 (제작)"
    },
    {
      "file": "rotating-gear.webm",
      "label": "회전하는 톱니바퀴 (제작)"
    }
  ]
};

// 대상 종류에 해당하는 샘플을 반환합니다
export const samplesFor = kind => catalog[kind] ?? [];
