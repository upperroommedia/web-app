// Keep this in sync with the pre-JavaScript fallback in index.html.
export default function AppLoading() {
  return (
    <div className="app-loading" role="status" aria-label="Loading Upper Room Media">
      <img src="/URM_icon.png" alt="" width={100} height={100} fetchPriority="high" />
    </div>
  );
}
