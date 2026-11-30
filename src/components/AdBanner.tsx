const AD_SRCDOC = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <base target="_blank" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 320px;
        height: 50px;
        overflow: hidden;
        background: transparent;
        display: flex;
        align-items: center;
        justify-content: center;
      }
    </style>
  </head>
  <body>
    <script>
      atOptions = {
        'key' : '538416bd0e065797607cd472168c58ca',
        'format' : 'iframe',
        'height' : 50,
        'width' : 320,
        'params' : {}
      };
    </script>
    <script data-cfasync="false" src="https://bicea.org/22/538416bd0e065797607cd472168c58ca"></script>
  </body>
</html>`;

export function AdBanner() {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5">
      <div className="overflow-hidden rounded-lg border border-white/[0.08] bg-[#0D0F14]/80 p-1 shadow-sm">
        <iframe
          title="Advertisement"
          srcDoc={AD_SRCDOC}
          width={320}
          height={50}
          scrolling="no"
          loading="lazy"
          className="block h-[50px] w-[320px] border-0 overflow-hidden bg-transparent"
        />
      </div>
    </div>
  );
}
